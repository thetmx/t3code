import type {
  GitCommandError,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsRemoveWorktreeInput,
} from "@t3tools/contracts/git";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as WorktreePool from "./WorktreePool.ts";

const HOUR_MS = 3_600_000;

/**
 * The one way to get and give back a worktree. Callers ask for a worktree the
 * way they would ask git for one and never learn whether it was created or
 * claimed from standby. It never blocks a launch or a removal: any failure
 * degrades to creating or removing the worktree directly.
 */
export class WorktreeManager extends Context.Service<
  WorktreeManager,
  {
    /**
     * Same contract as `git worktree add`: `newRefName` set creates that
     * branch from `refName`, otherwise `refName` is checked out as is;
     * `path` set pins the location, otherwise it is derived. With reuse
     * enabled a standby worktree is moved there and checked out instead.
     */
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    /**
     * Parks the worktree when `reuse` is set and reuse is on, otherwise removes it. Git refuses a
     * dirty one without `force`. One Git cannot move, such as with submodules, or with `headState`,
     * which only a plain removal checks, is never parked.
     */
    readonly removeWorktree: (
      input: VcsRemoveWorktreeInput & { readonly headState?: string | undefined },
    ) => Effect.Effect<void, GitCommandError>;
    /**
     * Removes standby worktrees past their time or count limit, or all of them
     * once reuse is disabled. A worktree that fails to remove is retried by the
     * next sweep.
     */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/git/WorktreeManager") {}

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const pool = yield* WorktreePool.WorktreePool;
  const fileSystem = yield* FileSystem.FileSystem;
  const settings = yield* Settings.ServerSettingsService;

  const reuseEnabled = settings.getSettings.pipe(
    Effect.map((current) => current.worktreeReuse.enabled),
    Effect.orElseSucceed(() => false),
  );

  // A removal that fails leaves the worktree queued in the pool, so the next sweep retries it.
  const discard = (cwd: string, path: string) =>
    git.removeWorktree({ cwd, path, force: true }).pipe(
      Effect.andThen(pool.forget(path)),
      Effect.catch((error) =>
        Effect.logWarning("failed to remove standby worktree; will retry", { path, error }).pipe(
          Effect.andThen(pool.condemn({ path, repoRoot: cwd })),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("failed to queue standby worktree for removal", { path, error }),
      ),
    );

  // The driver may have kept the checkout of a launch that failed, for its retry to resume.
  const failedLaunches = new Set<string>();

  const sweepLock = yield* Semaphore.make(1);
  const sweep = sweepLock
    .withPermits(1)(
      Effect.gen(function* () {
        const { enabled, maxStandby, standbyHours } = (yield* settings.getSettings).worktreeReuse;
        const evicted = yield* enabled
          ? pool.evict({ maxAgeMs: standbyHours * HOUR_MS, maxPerRepo: maxStandby })
          : pool.evictAll;
        yield* Effect.forEach(evicted, ({ path, repoRoot }) => discard(repoRoot, path), {
          discard: true,
        });
      }),
    )
    .pipe(Effect.catch((error) => Effect.logWarning("worktree standby sweep failed", { error })));

  // A claim deletes its pool row, so from there to the end of the reuse this
  // fiber alone owns the worktree and must remove it if the reuse does not
  // finish, including when it is interrupted.
  const claimStandby = (
    input: VcsCreateWorktreeInput,
    options: GitVcsDriver.CreateWorktreeOptions | undefined,
  ) =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        for (;;) {
          const standbyPath = Option.getOrUndefined(
            yield* pool.claim(input.cwd).pipe(Effect.orElseSucceed(() => Option.none<string>())),
          );
          if (standbyPath === undefined) return null;
          // Someone may have deleted the directory outside the app.
          if (yield* fileSystem.exists(standbyPath).pipe(Effect.orElseSucceed(() => false))) {
            // `path` follows the checkout: the driver reports its destination once it has moved it.
            return { path: standbyPath };
          }
        }
      }),
      (claim) =>
        claim === null
          ? Effect.succeed(null)
          : git
              .reuseWorktree(
                { ...input, standbyPath: claim.path },
                {
                  ...options,
                  progress: {
                    ...options?.progress,
                    onWorktreeClaimed: (path) =>
                      Effect.sync(() => {
                        claim.path = path;
                      }),
                  },
                },
              )
              .pipe(
                // Not before: a caller told of a reuse that fails would clean up the fresh checkout that
                // replaces it at the same path, which Git keeps for a retry.
                Effect.tap(
                  ({ worktree }) =>
                    options?.progress?.onWorktreeClaimed?.(worktree.path) ?? Effect.void,
                ),
                Effect.option,
                Effect.map(Option.getOrNull),
              ),
      (claim, exit) =>
        claim === null || (Exit.isSuccess(exit) && exit.value !== null)
          ? Effect.void
          : Effect.logWarning("standby worktree could not be reused; removing it", {
              path: claim.path,
            }).pipe(
              // Removing a checkout the failed reuse already removed is a no-op.
              Effect.andThen(discard(input.cwd, claim.path)),
            ),
    ).pipe(Effect.withSpan("WorktreeManager.claimStandby"));

  const createWorktree: WorktreeManager["Service"]["createWorktree"] = Effect.fn(
    "WorktreeManager.createWorktree",
  )(function* (input, options) {
    yield* VcsDriverRegistry.ensureGitCommand(
      registry,
      "WorktreeManager.createWorktree",
      input.cwd,
    );
    // An early worktree is held and dropped by the driver, so a claimed standby would leak.
    const launchId = options?.launchId ?? "";
    if (!input.ahead && !failedLaunches.has(launchId) && (yield* reuseEnabled)) {
      const reused = yield* claimStandby(input, options);
      if (reused !== null) return reused;
    }
    return yield* git.createWorktree(input, options).pipe(
      Effect.tap(() => Effect.sync(() => failedLaunches.delete(launchId))),
      Effect.tapError(() => Effect.sync(() => launchId !== "" && failedLaunches.add(launchId))),
    );
  });

  /** False when the worktree could not be moved aside and is still at `input.path`. */
  const park = Effect.fn("WorktreeManager.park")(function* (input: VcsRemoveWorktreeInput) {
    const parked = yield* git
      .parkWorktree({ cwd: input.cwd, path: input.path, discardChanges: input.force === true })
      .pipe(Effect.option);
    if (Option.isNone(parked)) {
      yield* Effect.logDebug("worktree not parked; removing it instead", { path: input.path });
      return false;
    }
    const { path } = parked.value;
    yield* pool.release({ path, repoRoot: input.cwd }).pipe(
      // Untracked, a parked worktree would sit on disk forever.
      Effect.catch((error) =>
        Effect.logWarning("failed to record standby worktree; removing it", { path, error }).pipe(
          Effect.andThen(discard(input.cwd, path)),
        ),
      ),
    );
    return true;
  });

  const removeWorktree: WorktreeManager["Service"]["removeWorktree"] = Effect.fn(
    "WorktreeManager.removeWorktree",
  )(function* (input) {
    yield* VcsDriverRegistry.ensureGitCommand(
      registry,
      "WorktreeManager.removeWorktree",
      input.cwd,
    );
    if (input.reuse === true && input.headState === undefined && (yield* reuseEnabled)) {
      if (yield* park(input)) {
        yield* sweep;
        return;
      }
    }
    yield* git.removeWorktree(input);
  });

  return WorktreeManager.of({ createWorktree, removeWorktree, sweep });
});

export const layer = Layer.effect(WorktreeManager, make);

/** Evicts expired standby worktrees on a timer and whenever the reuse settings change. */
export const reaperLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const manager = yield* WorktreeManager;
    const changes = yield* (yield* Settings.ServerSettingsService).subscribeChanges;
    yield* forkParked(manager.sweep.pipe(Effect.repeat(Schedule.spaced("10 minutes"))));
    yield* forkParked(
      changes.pipe(
        Stream.changesWith((a, b) => Equal.equals(a.worktreeReuse, b.worktreeReuse)),
        Stream.runForEach(() => manager.sweep),
      ),
    );
  }),
);
