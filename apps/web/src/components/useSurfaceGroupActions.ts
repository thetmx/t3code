import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { NewThreadTab, ServerSettings } from "@t3tools/contracts/settings";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sideThreadComposer, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import { getTerminalLabel } from "@t3tools/shared/terminalLabelsCopy";
import { readEnvironmentScope } from "../state/session";
import { useClosedViewStore } from "../closedViewStore";

import {
  composerTargetKey,
  hasComposerDraftFromAnotherTab,
  useComposerDraftStore,
} from "../composerDraftStore";
import { hasIncomingSnapShot } from "../lib/desktopSnapShot";
import { draftHasUnsentWork } from "../lib/draftHasUnsentWork";
import { isBrowserSettingsReadError } from "../browser/openFileInPreview";
import { useDiffPanelStore } from "../diffPanelStore";
import { msg, useMessages } from "gt-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useOwnerWindow } from "../lib/ownerWindow";
import { confirmTerminalClose } from "../lib/terminalCloseConfirm";
import { readLocalApi } from "../localApi";
import { requestWorkspaceFocus } from "../lib/workspaceFocus";
import {
  isPreviewSupportedInRuntime,
  readThreadPreviewState,
  setActivePreviewTab,
} from "../previewStateStore";
import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  withPullRequestUrlHost,
  type RightPanelSurface,
} from "../rightPanelStore";
import { readLoadedDeviceState } from "../state/device";
import { readThreadShell, waitForThreadShellRemoval } from "../state/entities";
import { previewEnvironment } from "../state/preview";
import { terminalEnvironment } from "../state/terminal";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { getClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { MAX_TERMINALS_PER_GROUP } from "../types";
import { agentControlledBrowserCloseConfirmation } from "./ChatView.logic";
import { needsDeviceSetup } from "./chat/useRightPanelActions";
import type { threadPullRequestPanelTarget } from "./pullRequest/pullRequestDetail.logic";
import { addBrowserSurface } from "./preview/addBrowserSurface";
import { closePreviewSession } from "./preview/closePreviewSession";
import { seedThreadTabs } from "./seedThreadTabs";
import { stackedThreadToast, toastManager } from "./ui/toast";

interface SurfaceGroupInput {
  /** Store key of the group whose surfaces these actions open, activate and close. */
  groupRef: ScopedThreadRef | null;
  /** Thread that owns the resources (terminals, browser sessions) the surfaces point at. */
  threadRef: ScopedThreadRef | null;
  surfaces: readonly RightPanelSurface[];
  activeSurface: RightPanelSurface | null;
  project: { readonly workspaceRoot: string } | null | undefined;
  /** Where new terminals start: the checkout's git root when known, else the project root. */
  gitCwd: string | null;
  worktreePath: string | null;
  /** Every terminal id the thread has used, so a new one never collides. */
  allocatableTerminalIds: readonly string[];
  terminalLabelsById: ReadonlyMap<string, string>;
  requestTerminalFocus: () => void;
  /** The thread has a diff to show: a Git folder, or turns that changed tracked repositories. */
  diffAvailable: boolean;
  /** Whether a diff is already showing, so activating one only announces the first. */
  diffOpen: boolean;
  onDiffPanelOpen: (() => void) | undefined;
  supportsPullRequests: boolean;
  pullRequestsSurfaceAvailable: boolean;
  pullRequestPanelTarget: ReturnType<typeof threadPullRequestPanelTarget>;
  subagentsSurfaceAvailable: boolean;
  /** Read when a device is added, so the device state is not subscribed until it is used. */
  serverSettings: ServerSettings | null;
  onRequestDeviceSetup: () => void;
}

/**
 * Opens, activates and closes the surfaces of one group (the side panel or the
 * main-area tabs). The group only decides which store entry is mutated; the
 * resources the surfaces point at always belong to the thread. The returned
 * actions keep one identity for the life of the component.
 */
export function useSurfaceGroupActions(input: SurfaceGroupInput) {
  const {
    groupRef,
    threadRef,
    surfaces,
    activeSurface,
    project,
    gitCwd,
    worktreePath,
    allocatableTerminalIds,
    terminalLabelsById,
    requestTerminalFocus,
    diffAvailable,
    diffOpen,
    onDiffPanelOpen,
    supportsPullRequests,
    pullRequestsSurfaceAvailable,
    pullRequestPanelTarget,
    subagentsSurfaceAvailable,
    serverSettings,
    onRequestDeviceSetup,
  } = input;
  const m = useMessages();
  // The window showing this group, whose dialogs and focus these actions use.
  const view = useOwnerWindow();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const closePreview = useAtomCommand(previewEnvironment.close, "preview close");
  const openTerminal = useAtomCommand(terminalEnvironment.open, "terminal open");
  const closeTerminalMutation = useAtomCommand(terminalEnvironment.close, "terminal close");
  const deleteThread = useAtomCommand(threadEnvironment.delete, "side chat delete");
  const storeCloseTerminal = useTerminalUiStateStore((state) => state.closeTerminal);

  const openBrowserTab = async (profileId?: string, duplicateFrom?: PreviewSessionSnapshot) => {
    if (
      !threadRef ||
      !groupRef ||
      !readEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope)
    )
      return;
    const result = await addBrowserSurface({
      threadRef,
      groupRef,
      openPreview,
      ...(profileId === undefined ? {} : { profileId }),
      ...(duplicateFrom === undefined ? {} : { duplicateFrom }),
    });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    if (isBrowserSettingsReadError(error)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Unable to open browser")),
          description: errorDisplayMessage(error, m) ?? error.message,
        }),
      );
    }
  };
  const addBrowser = (profileId?: string) => {
    void openBrowserTab(profileId);
  };
  const duplicateBrowser = (surface: RightPanelSurface) => {
    if (!threadRef || surface.kind !== "preview" || !surface.resourceId) return;
    const snapshot = readThreadPreviewState(threadRef).sessions[surface.resourceId];
    if (snapshot) void openBrowserTab(undefined, snapshot);
  };
  const addDiff = () => {
    if (!groupRef || !threadRef || !diffAvailable) return;
    useDiffPanelStore.getState().selectDefaultScope(threadRef);
    useRightPanelStore.getState().open(groupRef, "diff");
    onDiffPanelOpen?.();
  };
  const openChanges = (repositoryPath: string | null, scope: "branch" | "unstaged") => {
    if (!groupRef || !threadRef) return;
    const diff = useDiffPanelStore.getState();
    if (repositoryPath === null) diff.selectDefaultScope(threadRef, null);
    else diff.selectGitScope(threadRef, scope, repositoryPath);
    useRightPanelStore.getState().open(groupRef, "diff");
    onDiffPanelOpen?.();
  };
  const addFiles = () => {
    if (!groupRef || !project) return;
    useRightPanelStore.getState().open(groupRef, "files");
  };
  const addPullRequest = () => {
    if (!supportsPullRequests || groupRef === null || pullRequestPanelTarget === null) return;
    useRightPanelStore
      .getState()
      .openPullRequest(groupRef, withPullRequestUrlHost(pullRequestPanelTarget));
  };
  const addPullRequests = () => {
    if (!groupRef || !pullRequestsSurfaceAvailable) return;
    useRightPanelStore.getState().open(groupRef, "pull-requests");
  };
  const addSubagents = () => {
    if (!groupRef || !subagentsSurfaceAvailable) return;
    useRightPanelStore.getState().open(groupRef, "subagents");
  };
  const keepFile = (relativePath: string) => {
    if (!groupRef) return;
    useRightPanelStore.getState().keepFile(groupRef, relativePath);
  };
  const addDevice = () => {
    if (!groupRef || !threadRef) return;
    if (needsDeviceSetup(readLoadedDeviceState(threadRef.environmentId), serverSettings)) {
      onRequestDeviceSetup();
      return;
    }
    useRightPanelStore.getState().open(groupRef, "device");
  };

  const openTerminalTab = (terminalId: string) => {
    if (
      !groupRef ||
      !threadRef ||
      !project ||
      !readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)
    )
      return;
    const cwd = gitCwd ?? project.workspaceRoot;
    useRightPanelStore.getState().openTerminal(groupRef, terminalId);
    void openTerminal({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        terminalId,
        cwd,
        ...(worktreePath != null ? { worktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath,
        }),
      },
    });
  };
  const addTerminal = () => {
    if (
      !groupRef ||
      !threadRef ||
      !project ||
      !readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)
    )
      return;
    openTerminalTab(nextTerminalId(allocatableTerminalIds));
    requestTerminalFocus();
  };
  const seedTabs = (entries: readonly NewThreadTab[]) => {
    if (!groupRef || entries.length === 0) return Promise.resolve();
    return seedThreadTabs({
      entries,
      usedTerminalIds: allocatableTerminalIds,
      open: {
        terminal: openTerminalTab,
        files: addFiles,
        diff: addDiff,
        browser: isPreviewSupportedInRuntime() ? () => openBrowserTab() : null,
      },
      settle: () => useRightPanelStore.getState().close(groupRef),
    });
  };
  const splitTerminal = (direction: "horizontal" | "vertical" = "horizontal") => {
    if (
      !groupRef ||
      !threadRef ||
      !readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope) ||
      !project ||
      activeSurface?.kind !== "terminal" ||
      activeSurface.terminalIds.length >= MAX_TERMINALS_PER_GROUP
    ) {
      return;
    }
    const terminalId = nextTerminalId(allocatableTerminalIds);
    const cwd = gitCwd ?? project.workspaceRoot;
    useRightPanelStore.getState().splitTerminal(groupRef, activeSurface.id, terminalId, direction);
    requestTerminalFocus();
    void openTerminal({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        terminalId,
        cwd,
        ...(worktreePath != null ? { worktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath,
        }),
      },
    });
  };
  const splitTerminalVertical = () => {
    splitTerminal("vertical");
  };
  const activateTerminal = (terminalId: string) => {
    if (!groupRef || activeSurface?.kind !== "terminal") return;
    useRightPanelStore.getState().activateTerminal(groupRef, activeSurface.id, terminalId);
    requestTerminalFocus();
  };
  const closeTerminal = (terminalId: string) => {
    if (
      !groupRef ||
      !threadRef ||
      !readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope) ||
      activeSurface?.kind !== "terminal"
    )
      return;
    void closeTerminalMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, terminalId, deleteHistory: true },
    });
    storeCloseTerminal(threadRef, terminalId);
    useRightPanelStore.getState().closeTerminal(groupRef, activeSurface.id, terminalId);
    requestTerminalFocus();
  };
  const requestCloseTerminal = (terminalId: string) => {
    const label = terminalLabelsById.get(terminalId) ?? getTerminalLabel(terminalId, m);
    void confirmTerminalClose([label], view).then((confirmed) => {
      if (confirmed) closeTerminal(terminalId);
    });
  };

  const activate = (surface: RightPanelSurface) => {
    if (!groupRef || !threadRef) return;
    useRightPanelStore.getState().activateSurface(groupRef, surface.id);
    if (surface.kind === "preview" && surface.resourceId) {
      setActivePreviewTab(threadRef, surface.resourceId);
    }
    if (surface.kind === "terminal") {
      requestTerminalFocus();
    }
    if (surface.kind === "thread") {
      const kind = sideThreadKindOf(
        readThreadShell(scopeThreadRef(threadRef.environmentId, surface.threadId)),
      );
      // A thread with no composer, or one not known yet, takes focus as any other tab does.
      requestWorkspaceFocus(
        kind !== null && sideThreadComposer(kind) === "composer"
          ? {
              area: "panel",
              selector: `[data-side-chat-pane="${CSS.escape(surface.threadId)}"] [data-workspace-area="composer"] [contenteditable="true"]`,
            }
          : { area: "panel" },
        view.document,
      );
    }
    if (surface.kind === "diff" && !diffOpen) {
      onDiffPanelOpen?.();
    }
  };

  const cleanupSurfaces = (closing: readonly RightPanelSurface[]) => {
    if (!threadRef) return;
    const previewSessions = readThreadPreviewState(threadRef).sessions;
    for (const surface of closing) {
      if (
        readEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope) &&
        surface.kind === "preview" &&
        surface.resourceId
      ) {
        void closePreviewSession({
          closePreview,
          snapshot: previewSessions[surface.resourceId] ?? null,
          tabId: surface.resourceId,
          threadRef,
        });
      }
      if (
        surface.kind === "terminal" &&
        readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)
      ) {
        for (const terminalId of surface.terminalIds) {
          storeCloseTerminal(threadRef, terminalId);
          void closeTerminalMutation({
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId, terminalId, deleteHistory: true },
          });
        }
      }
      if (
        surface.kind === "thread" &&
        // Only a side chat the shell still lists is thrown away with its tab; a subagent belongs to
        // its parent's work, and an unlisted side chat is already deleted.
        readThreadShell(scopeThreadRef(threadRef.environmentId, surface.threadId))?.lineage
          .sideChat === true &&
        readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
      ) {
        const sideChatRef = scopeThreadRef(threadRef.environmentId, surface.threadId);
        // The server cannot see a draft, a SnapShot about to join it, or a message still on its way
        // out. Keep the tab reopenable.
        const { sendingDraftsByThreadKey } = useComposerDraftStore.getState();
        if (
          draftHasUnsentWork(sideChatRef) ||
          hasIncomingSnapShot(sideChatRef) ||
          sendingDraftsByThreadKey[composerTargetKey(sideChatRef)] !== undefined ||
          hasComposerDraftFromAnotherTab(sideChatRef)
        ) {
          continue;
        }
        const closedFrom = groupRef;
        // The server keeps a side chat with a run or message. Reopen cannot tell one it deleted from
        // an idle subagent the shell leaves out, so forget the tab once the server has removed it.
        void deleteThread({
          environmentId: threadRef.environmentId,
          input: { threadId: surface.threadId, onlyIfUnused: true },
        }).then(async (result) => {
          if (result._tag !== "Success" || !(await waitForThreadShellRemoval(sideChatRef))) return;
          const closedViews = useClosedViewStore.getState();
          for (const entry of closedViews.entries) {
            if (
              entry.kind === "panel-tab" &&
              entry.surface.id === surface.id &&
              closedFrom !== null &&
              scopedThreadKey(entry.threadRef) === scopedThreadKey(closedFrom)
            ) {
              closedViews.remove(entry.id);
            }
          }
        });
      }
    }
  };
  const closeAfterAgentBrowserConfirmation = (
    closing: readonly RightPanelSurface[],
    closeSurfaces: () => void,
  ) => {
    if (!threadRef) return;
    const message = agentControlledBrowserCloseConfirmation(
      closing,
      readThreadPreviewState(threadRef).desktopByTabId,
      m,
    );
    if (!message || !getClientSettings().confirmTerminalClose) {
      closeSurfaces();
      return;
    }
    const localApi = readLocalApi();
    if (!localApi) return;
    void localApi.dialogs.confirm(message, { variant: "destructive" }).then(
      (confirmed) => {
        if (confirmed) closeSurfaces();
      },
      () => undefined,
    );
  };
  const syncActivePreviewSurface = () => {
    if (!groupRef || !threadRef) return;
    const nextActiveSurface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      groupRef,
    );
    if (nextActiveSurface?.kind === "preview" && nextActiveSurface.resourceId) {
      setActivePreviewTab(threadRef, nextActiveSurface.resourceId);
    }
  };
  const finishClose = (toClose: readonly RightPanelSurface[]) => {
    if (!groupRef) return;
    const store = useRightPanelStore.getState();
    const activeId = selectActiveRightPanelSurface(store.byThreadKey, groupRef)?.id;
    const openIds = new Set(
      selectThreadRightPanelState(store.byThreadKey, groupRef).surfaces.map(
        (surface) => surface.id,
      ),
    );
    const closing = toClose.filter((surface) => openIds.has(surface.id));
    if (closing.length === 0) return;
    // Close the tabs before releasing sessions, which can prune the tabs during reconciliation.
    store.closeSurfaces(
      groupRef,
      closing.map((surface) => surface.id),
    );
    // The active tab's session closes last so reopening restores it first.
    cleanupSurfaces(
      closing.toSorted(
        (left, right) => Number(left.id === activeId) - Number(right.id === activeId),
      ),
    );
    syncActivePreviewSurface();
    if (
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, groupRef)?.id !==
      activeId
    ) {
      requestTerminalFocus();
    }
  };
  const close = (surface: RightPanelSurface) => {
    if (!groupRef) return;
    const finish = () => finishClose([surface]);
    if (surface.kind === "preview") {
      closeAfterAgentBrowserConfirmation([surface], finish);
      return;
    }
    if (
      surface.kind !== "terminal" ||
      !threadRef ||
      !readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)
    ) {
      finish();
      return;
    }
    const activeLabel =
      terminalLabelsById.get(surface.activeTerminalId) ??
      getTerminalLabel(surface.activeTerminalId, m);
    const otherLabels = surface.terminalIds
      .filter((terminalId) => terminalId !== surface.activeTerminalId)
      .map((terminalId) => terminalLabelsById.get(terminalId) ?? getTerminalLabel(terminalId, m));
    void confirmTerminalClose([activeLabel, ...otherLabels], view).then((confirmed) => {
      if (confirmed) finish();
    });
  };
  const closeConfirmed = (closing: readonly RightPanelSurface[]) => {
    closeAfterAgentBrowserConfirmation(closing, () => {
      const labels =
        threadRef && readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)
          ? closing.flatMap((surface) =>
              surface.kind === "terminal"
                ? surface.terminalIds.map(
                    (terminalId) =>
                      terminalLabelsById.get(terminalId) ?? getTerminalLabel(terminalId, m),
                  )
                : [],
            )
          : [];
      const [first, ...rest] = labels;
      if (first === undefined) {
        finishClose(closing);
        return;
      }
      void confirmTerminalClose([first, ...rest], view).then((confirmed) => {
        if (confirmed) finishClose(closing);
      });
    });
  };
  const closeOthers = (surface: RightPanelSurface) => {
    if (!groupRef) return;
    closeConfirmed(surfaces.filter((entry) => entry.id !== surface.id));
  };
  const closeToRight = (surface: RightPanelSurface) => {
    if (!groupRef) return;
    const surfaceIndex = surfaces.findIndex((entry) => entry.id === surface.id);
    if (surfaceIndex < 0) return;
    closeConfirmed(surfaces.slice(surfaceIndex + 1));
  };
  const closeAll = () => {
    if (!groupRef) return;
    closeConfirmed(surfaces);
  };

  // Fixed identities, so the actions can go into props and dependency arrays
  // without keeping an old render alive (see useStableCallback).
  const addBrowserStable = useStableCallback(addBrowser);
  const duplicateBrowserStable = useStableCallback(duplicateBrowser);
  const addDiffStable = useStableCallback(addDiff);
  const openChangesStable = useStableCallback(openChanges);
  const addFilesStable = useStableCallback(addFiles);
  const addPullRequestStable = useStableCallback(addPullRequest);
  const addPullRequestsStable = useStableCallback(addPullRequests);
  const addSubagentsStable = useStableCallback(addSubagents);
  const keepFileStable = useStableCallback(keepFile);
  const addDeviceStable = useStableCallback(addDevice);
  const addTerminalStable = useStableCallback(addTerminal);
  const seedTabsStable = useStableCallback(seedTabs);
  const splitTerminalStable = useStableCallback(splitTerminal);
  const splitTerminalVerticalStable = useStableCallback(splitTerminalVertical);
  const activateTerminalStable = useStableCallback(activateTerminal);
  const closeTerminalStable = useStableCallback(closeTerminal);
  const requestCloseTerminalStable = useStableCallback(requestCloseTerminal);
  const activateStable = useStableCallback(activate);
  const closeStable = useStableCallback(close);
  const closeOthersStable = useStableCallback(closeOthers);
  const closeToRightStable = useStableCallback(closeToRight);
  const closeAllStable = useStableCallback(closeAll);
  const closeSelectedStable = useStableCallback(closeConfirmed);
  return {
    addBrowser: addBrowserStable,
    duplicateBrowser: duplicateBrowserStable,
    addDiff: addDiffStable,
    openChanges: openChangesStable,
    addFiles: addFilesStable,
    addPullRequest: addPullRequestStable,
    addPullRequests: addPullRequestsStable,
    addSubagents: addSubagentsStable,
    keepFile: keepFileStable,
    addDevice: addDeviceStable,
    addTerminal: addTerminalStable,
    seedTabs: seedTabsStable,
    splitTerminal: splitTerminalStable,
    splitTerminalVertical: splitTerminalVerticalStable,
    activateTerminal: activateTerminalStable,
    closeTerminal: closeTerminalStable,
    requestCloseTerminal: requestCloseTerminalStable,
    activate: activateStable,
    close: closeStable,
    closeOthers: closeOthersStable,
    closeToRight: closeToRightStable,
    closeAll: closeAllStable,
    closeSelected: closeSelectedStable,
  };
}
