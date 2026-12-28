import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it, vi } from "vite-plus/test";
import { dedupeRemoteBranchesWithLocalMatches } from "@t3tools/shared/git";
import {
  buildEnvironmentPaletteOptions,
  buildWorkspacePaletteOptions,
  isWorktreeChangeBlocked,
  resolveBranchSelectionTarget,
  resolveDraftEnvModeAfterBranchChange,
  resolveEnvironmentSelectionAfterBranchChange,
  resolveBranchToolbarValue,
  resolveConfirmedSelectedRef,
  resolveLocalCheckoutBranchMismatch,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
  isBranchHoldCurrent,
} from "./BranchToolbar.logic";

const localEnvironmentId = EnvironmentId.make("environment-local");
const remoteEnvironmentId = EnvironmentId.make("environment-remote");

describe("buildEnvironmentPaletteOptions", () => {
  const environments = [
    {
      environmentId: localEnvironmentId,
      projectId: null,
      label: "MacBook",
      isPrimary: true,
      machine: "laptop" as const,
    },
    {
      environmentId: remoteEnvironmentId,
      projectId: null,
      label: "Build box",
      isPrimary: false,
      machine: "server" as const,
    },
  ];

  it("lists the environments, marks the current one, and reports the chosen id", () => {
    const select = vi.fn();
    const options = buildEnvironmentPaletteOptions({
      environments,
      environmentId: remoteEnvironmentId,
      autoEnvironmentLabel: undefined,
      onAutoEnvironment: undefined,
      select,
    });

    expect(options.map(({ id, description, selected }) => ({ id, description, selected }))).toEqual(
      [
        { id: localEnvironmentId, description: "This device", selected: false },
        { id: remoteEnvironmentId, description: null, selected: true },
      ],
    );
    options[0]?.select();
    expect(select.mock.calls).toEqual([[localEnvironmentId]]);
  });

  it("leads with auto balance and marks it current while it picks the environment", () => {
    const onAutoEnvironment = vi.fn();
    const options = buildEnvironmentPaletteOptions({
      environments,
      environmentId: remoteEnvironmentId,
      autoEnvironmentLabel: "Auto: Build box",
      onAutoEnvironment,
      select: () => {},
    });

    expect(options.map(({ id, label, selected }) => ({ id, label, selected }))).toEqual([
      { id: "auto", label: "Auto: Build box", selected: true },
      { id: localEnvironmentId, label: "MacBook", selected: false },
      { id: remoteEnvironmentId, label: "Build box", selected: false },
    ]);
    options[0]?.select();
    expect(onAutoEnvironment).toHaveBeenCalledOnce();
  });
});

describe("buildWorkspacePaletteOptions", () => {
  it("lists the dropdown choices and marks the current one", () => {
    const options = buildWorkspacePaletteOptions({
      activeWorktreePath: null,
      effectiveEnvMode: "local",
      previousWorktree: null,
      select: () => {},
    });

    expect(options.map(({ id, label, selected }) => ({ id, label, selected }))).toEqual([
      { id: "local", label: "Current checkout", selected: true },
      { id: "worktree", label: "New worktree", selected: false },
    ]);
  });

  it("offers the previous worktree with its branch and reports the chosen id", () => {
    const select = vi.fn();
    const options = buildWorkspacePaletteOptions({
      activeWorktreePath: "/wt/current",
      effectiveEnvMode: "local",
      previousWorktree: { branch: "t3/fix-thing", worktreePath: "/wt/previous" },
      select,
    });

    expect(options.map(({ id, label }) => ({ id, label }))).toEqual([
      { id: "local", label: "Current worktree" },
      { id: "worktree", label: "New worktree" },
      { id: "previous-worktree", label: "Previous worktree" },
    ]);
    expect(options[2]?.description).toBe("t3/fix-thing");

    options[1]?.select();
    options[2]?.select();
    expect(select.mock.calls).toEqual([["worktree"], ["previous-worktree"]]);
  });

  it("marks a new worktree as current when one is being created", () => {
    const options = buildWorkspacePaletteOptions({
      activeWorktreePath: null,
      effectiveEnvMode: "worktree",
      previousWorktree: null,
      select: () => {},
    });

    expect(options.find((option) => option.selected)?.id).toBe("worktree");
  });
});

describe("resolveDraftEnvModeAfterBranchChange", () => {
  it("switches to local mode when returning from an existing worktree to the main worktree", () => {
    expect(
      resolveDraftEnvModeAfterBranchChange({
        nextWorktreePath: null,
        currentWorktreePath: "/repo/.t3/worktrees/feature-a",
        effectiveEnvMode: "worktree",
      }),
    ).toBe("local");
  });

  it("uses worktree mode when selecting a ref already attached to a worktree", () => {
    expect(
      resolveDraftEnvModeAfterBranchChange({
        nextWorktreePath: "/repo/.t3/worktrees/feature-a",
        currentWorktreePath: null,
        effectiveEnvMode: "local",
      }),
    ).toBe("worktree");
  });
});

describe("resolveEnvironmentSelectionAfterBranchChange", () => {
  it.each([
    ["a remote base keeps Auto balance", false, true, undefined, "auto"],
    ["a remote base keeps a hand-picked machine", false, true, "manual", "manual"],
    ["the default base fill keeps Auto balance", true, false, "auto", "auto"],
    ["a local branch pins its machine", false, false, "auto", "manual"],
  ] as const)("%s", (_label, automatic, remoteBase, current, expected) => {
    expect(resolveEnvironmentSelectionAfterBranchChange({ automatic, remoteBase, current })).toBe(
      expected,
    );
  });
});

describe("resolveBranchToolbarValue", () => {
  it.each([
    ["the checkout's branch", "local", null, "feature", "feature"],
    ["the new worktree's base, not the checkout's", "worktree", null, null, "main"],
  ] as const)("shows %s", (_label, envMode, activeWorktreePath, currentGitBranch, expected) => {
    expect(
      resolveBranchToolbarValue({
        envMode,
        activeWorktreePath,
        activeThreadBranch: "main",
        currentGitBranch,
      }),
    ).toBe(expected);
  });
});

describe("resolveLocalCheckoutBranchMismatch", () => {
  it("detects when a local thread is associated with a different branch than the checkout", () => {
    expect(
      resolveLocalCheckoutBranchMismatch({
        effectiveEnvMode: "local",
        activeWorktreePath: null,
        activeThreadBranch: "feature/thread",
        currentGitBranch: "feature/current",
      }),
    ).toEqual({
      threadBranch: "feature/thread",
      currentBranch: "feature/current",
    });
  });
});

describe("dedupeRemoteBranchesWithLocalMatches", () => {
  it.each([
    ["feature/demo", "origin/feature/demo", true],
    ["feature/demo", "feature/demo", false],
  ])("filters origin ref %s / %s (hidden: %s)", (localName, remoteName, hidden) => {
    const input: VcsRef[] = [
      {
        name: localName,
        current: false,
        isDefault: false,
        worktreePath: null,
      },
      {
        name: remoteName,
        isRemote: true,
        remoteName: "origin",
        current: false,
        isDefault: false,
        worktreePath: null,
      },
      {
        name: "origin/feature/remote-only",
        isRemote: true,
        remoteName: "origin",
        current: false,
        isDefault: false,
        worktreePath: null,
      },
    ];

    const result = dedupeRemoteBranchesWithLocalMatches(input);
    const expected = hidden ? [input[0], input[2]] : input;
    expect(result).toEqual(expected);
    for (const [index, ref] of result.entries()) {
      expect(ref).toBe(expected[index]);
    }
  });
});

describe("resolveBranchSelectionTarget", () => {
  it("reuses an existing secondary worktree for the selected ref", () => {
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo/nested-checkout/packages/app",
        activeProjectCheckoutRoot: "/repo/nested-checkout",
        activeWorktreePath: null,
        refName: { isDefault: true, worktreePath: "/repo" },
      }),
    ).toEqual({
      checkoutCwd: "/repo",
      nextWorktreePath: "/repo",
      reuseExistingWorktree: true,
      staysInActiveCheckout: false,
    });
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo",
        activeWorktreePath: "/repo/.t3/worktrees/feature-a",
        refName: {
          isDefault: false,
          worktreePath: "/repo/.t3/worktrees/feature-b",
        },
      }),
    ).toEqual({
      checkoutCwd: "/repo/.t3/worktrees/feature-b",
      nextWorktreePath: "/repo/.t3/worktrees/feature-b",
      reuseExistingWorktree: true,
      staysInActiveCheckout: false,
    });
  });

  it("switches back to the main repo when the ref already lives there", () => {
    // A subdirectory project's own checkout is reported at the repository root.
    // The checkout root is undefined until the project's status loads.
    for (const [activeProjectCwd, activeWorktreePath, activeProjectCheckoutRoot] of [
      ["/repo", "/repo/.t3/worktrees/feature-a", "/repo"],
      ["/repo/packages/app", "/repo/.t3/worktrees/feature-a", "/repo"],
      ["/repo/packages/app", null, "/repo"],
      ["/repo/packages/app", "/repo/.t3/worktrees/feature-a", undefined],
      ["/repo/packages/app", null, undefined],
    ] as const) {
      expect(
        resolveBranchSelectionTarget({
          activeProjectCwd,
          activeProjectCheckoutRoot,
          activeWorktreePath,
          refName: {
            isDefault: true,
            worktreePath: "/repo",
          },
        }),
      ).toEqual({
        checkoutCwd: "/repo",
        nextWorktreePath: null,
        reuseExistingWorktree: true,
        // A ref listed in the thread's own checkout may be stale, so it is checked out, not assumed.
        staysInActiveCheckout: activeWorktreePath === null,
      });
    }
  });

  it("keeps checkout in the current worktree for non-default refs", () => {
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo",
        activeWorktreePath: "/repo/.t3/worktrees/feature-a",
        refName: {
          isDefault: false,
          worktreePath: null,
        },
      }),
    ).toEqual({
      checkoutCwd: "/repo/.t3/worktrees/feature-a",
      nextWorktreePath: "/repo/.t3/worktrees/feature-a",
      reuseExistingWorktree: false,
      staysInActiveCheckout: true,
    });
  });
});

describe("isWorktreeChangeBlocked", () => {
  const runtime = (status: "preparing" | "running" | "completed") => ({
    status,
    activeRunId: status === "completed" ? null : RunId.make("run"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
  });

  it.each([
    ["preparing", "/repo/wt-a", null, true],
    ["running", "/repo/wt-a", "/repo/wt-b", true],
    ["running", "/repo/wt-a", "/repo/wt-a", false],
    ["completed", "/repo/wt-a", null, false],
  ] as const)(
    "a %s turn moving %s -> %s is blocked: %s",
    (status, currentWorktreePath, nextWorktreePath, blocked) => {
      expect(
        isWorktreeChangeBlocked({
          runtime: runtime(status),
          currentWorktreePath,
          nextWorktreePath,
        }),
      ).toBe(blocked);
    },
  );
});

describe("shouldIncludeBranchPickerItem", () => {
  it("matches a Greek branch when the lowercased query ends in final sigma", () => {
    for (const normalizedQuery of ["feature/ΟΣ".toLowerCase(), "feature/οσ"]) {
      expect(
        shouldIncludeBranchPickerItem({
          itemValue: "feature/ΟΣΑ",
          normalizedQuery,
          createBranchItemValue: null,
          checkoutPullRequestItemValue: null,
        }),
      ).toBe(true);
    }
  });
});

describe("isBranchHoldCurrent", () => {
  const environmentId = EnvironmentId.make("env-a");
  const hold = {
    branch: "feature",
    environmentId,
    checkouts: [{ cwd: "/repo", replaces: "main" }],
  };
  const current = { canonicalBranch: "main", environmentId, cwd: "/repo" };

  it("keeps showing the checked-out branch while status still reports the old one", () => {
    expect(isBranchHoldCurrent(hold, current)).toBe(true);
  });

  it("lets go once status moves, even to a different branch than the checkout", () => {
    for (const canonicalBranch of ["feature", "other", null]) {
      expect(isBranchHoldCurrent(hold, { ...current, canonicalBranch })).toBe(false);
    }
  });
});

describe("sanitizeNewRefName", () => {
  it("collapses a run of whitespace into a single dash", () => {
    expect(sanitizeNewRefName("new   branch")).toBe("new-branch");
  });
});

describe("resolveConfirmedSelectedRef", () => {
  const listed: VcsRef = {
    name: "previous",
    isRemote: false,
    current: false,
    isDefault: false,
    worktreePath: "/worktree-b",
  };

  it.each([
    [
      "the claimed worktree still has it checked out",
      [{ ...listed, current: true }],
      "/worktree-b",
    ],
    ["the claimed worktree lists it but not as current", [{ ...listed, worktreePath: null }], null],
    ["the claimed worktree is detached while rebasing it", [listed], "/worktree-b"],
  ] as const)("%s", (_label, refs, expected) => {
    expect(resolveConfirmedSelectedRef(listed, refs === null ? null : { refs }).worktreePath).toBe(
      expected,
    );
  });
});
