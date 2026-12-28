/**
 * Runs a second T3 server beside this one for each ACP machine. Its only provider is that
 * machine's ACP agent command, so clients can pick an agent that works elsewhere, such as a
 * cloud agent platform, as an environment of its own.
 *
 * @module acpMachines/AcpMachines
 */
import {
  type AcpMachine,
  type AcpMachineConfig,
  AcpMachineError,
  AcpMachineId,
} from "@t3tools/contracts/acpMachines";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsType } from "@t3tools/contracts/settings";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { isProcessAlive, readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";

const ACP_REGISTRY = ProviderDriverKind.make("acpRegistry");
const MACHINE_INSTANCE = ProviderInstanceId.make("acp-machine");

const StoredMachines = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: AcpMachineId,
      label: Schema.String,
      command: Schema.String,
      args: Schema.Array(Schema.String),
      env: Schema.Record(Schema.String, Schema.String),
      port: Schema.Int,
    }),
  ),
);
type StoredMachine = (typeof StoredMachines.Type)[number];
type MachineConfig = Omit<StoredMachine, "port">;
const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeStoredMachines = Schema.decodeEffect(StoredMachines);
const encodeStoredMachines = Schema.encodeEffect(StoredMachines);
const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);
const decodeInstances = Schema.decodeUnknownEffect(ProviderInstanceConfigMap);
const decodeDescriptorResponse = HttpClientResponse.schemaBodyJson(
  Schema.Struct({ environmentId: Schema.String }),
);

/** Only the machine's ACP agent, marked remote, so the environment has a single agent. */
export function acpMachineSettings(
  settings: Readonly<Record<string, unknown>>,
  configured: ProviderInstanceConfigMap,
  machine: MachineConfig,
  host: Pick<ServerSettingsType, "worktreeReuse" | "storageCleanup">,
) {
  const instances = { ...configured };
  for (const driver of BUILT_IN_DRIVERS) {
    if (driver.metadata.hasDefaultInstance === false) continue;
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    instances[instanceId] = { ...instances[instanceId], driver: driver.driverKind, enabled: false };
  }
  const current = instances[MACHINE_INSTANCE];
  instances[MACHINE_INSTANCE] = {
    ...current,
    driver: ACP_REGISTRY,
    displayName: machine.label,
    enabled: true,
    environment: Object.entries(machine.env).map(([name, value]) => ({
      name,
      value,
      sensitive: true,
    })),
    config: {
      ...(typeof current?.config === "object" ? current.config : {}),
      source: "local",
      commandPath: machine.command,
      commandArgs: machine.args,
      remote: true,
    },
  };
  return {
    ...settings,
    worktreeReuse: host.worktreeReuse,
    storageCleanup: host.storageCleanup,
    providerInstances: instances,
    defaultModelSelection: settings.defaultModelSelection ?? {
      instanceId: MACHINE_INSTANCE,
      model: "default",
    },
  };
}

export class AcpMachines extends Context.Service<
  AcpMachines,
  {
    readonly list: Effect.Effect<{ readonly machines: ReadonlyArray<AcpMachine> }, AcpMachineError>;
    readonly upsert: (input: AcpMachineConfig) => Effect.Effect<
      {
        readonly environmentId: EnvironmentId | null;
        readonly pairingUrl: string;
      },
      AcpMachineError
    >;
    readonly remove: (input: { readonly id: AcpMachineId }) => Effect.Effect<void, AcpMachineError>;
  }
>()("t3/acpMachines/AcpMachines") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;
  const httpClient = yield* HttpClient.HttpClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const hostEnvironment = yield* HostProcess.Environment;
  const command = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const scope = yield* Effect.scope;
  // Requests run later; they use the services this layer was built with.
  const context = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();

  const rootDir = path.join(config.baseDir, "acp-machines");
  const storePath = path.join(rootDir, "machines.json");
  const machineDir = (id: AcpMachineId) => path.join(rootDir, id);
  const machinePaths = (id: AcpMachineId) =>
    ServerConfig.deriveServerPaths(machineDir(id), undefined).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  const self = (
    machine: Pick<StoredMachine, "id" | "label">,
    args: ReadonlyArray<string>,
    output: "pipe" | "ignore" = "ignore",
  ) =>
    ChildProcess.make(
      command,
      [...(isExecutable ? [] : [entry]), ...args, "--base-dir", machineDir(machine.id)],
      {
        // The child is a server of its own: this one's port, home, dev URL and bootstrap fd are not its.
        env: {
          ...Object.fromEntries(
            Object.keys(hostEnvironment)
              .filter((key) => key.startsWith("T3CODE_") || key.startsWith("VITE_"))
              .map((key) => [key, undefined]),
          ),
          T3CODE_ENVIRONMENT_LABEL: machine.label,
          // Its agent works on another machine, so a worktree per thread would only cost disk.
          T3CODE_THREADS_IN_PROJECT_FOLDER: "1",
        },
        extendEnv: true,
        stdin: "ignore",
        ...(output === "pipe" ? {} : { stdout: "ignore", stderr: "ignore" }),
      },
    );

  const failWith = (detail: string) => (cause: unknown) =>
    Effect.logWarning("acp-machines.failed", { detail, cause }).pipe(
      Effect.andThen(Effect.fail(new AcpMachineError({ detail }))),
    );

  // Only a missing file is empty; an unreadable one must not be overwritten by the next save.
  const readStored = fileSystem.readFileString(storePath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeStoredMachines),
    Effect.catch(failWith("Could not read the saved ACP machines.")),
  );
  const writeStored = (machines: ReadonlyArray<StoredMachine>) =>
    encodeStoredMachines(machines).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: storePath, contents })),
      Effect.provide(context),
    );
  const readEnvironmentId = (id: AcpMachineId) =>
    machinePaths(id).pipe(
      Effect.flatMap((paths) => fileSystem.readFileString(paths.environmentIdPath)),
      Effect.map((value) => EnvironmentId.make(value.trim())),
      Effect.orElseSucceed(() => null),
    );

  const servesMachine = (id: AcpMachineId, origin: string) =>
    Effect.all([
      httpClient
        .get(`${origin}/.well-known/t3/environment`)
        .pipe(Effect.flatMap(decodeDescriptorResponse)),
      readEnvironmentId(id),
    ]).pipe(
      Effect.map(([descriptor, environmentId]) => descriptor.environmentId === environmentId),
      Effect.timeout("3 seconds"),
      Effect.orElseSucceed(() => false),
    );

  const sidecars = new Map<AcpMachineId, Fiber.Fiber<never>>();
  const runSidecarOnce = Effect.fn("AcpMachines.runSidecar")(
    function* (machine: StoredMachine) {
      // A server left behind by a crashed parent is stopped so the one below is supervised. Its
      // record's address must answer as this machine, so a reused pid is never signalled.
      const paths = yield* machinePaths(machine.id);
      const live = yield* readLiveServerRuntimeState(paths.serverRuntimeStatePath).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(live) && (yield* servesMachine(machine.id, live.value.origin))) {
        const { pid } = live.value;
        // It may have exited since the record was read.
        yield* Effect.try({ try: () => process.kill(pid, "SIGTERM"), catch: () => pid }).pipe(
          Effect.ignore,
        );
        yield* Effect.sync(() => isProcessAlive(pid)).pipe(
          Effect.repeat({ until: (alive) => !alive, schedule: Schedule.spaced("200 millis") }),
          Effect.timeout("10 seconds"),
          Effect.ignore,
        );
      }
      const child = yield* spawner.spawn(
        self(machine, ["serve", "--host", "127.0.0.1", "--port", String(machine.port)]),
      );
      const exitCode = yield* child.exitCode;
      yield* Effect.logWarning("acp-machines.server-exited", { id: machine.id, exitCode });
      yield* Effect.sleep("5 seconds");
    },
    Effect.scoped,
    Effect.catchCause((cause) =>
      Effect.logWarning("acp-machines.server-failed", { cause }).pipe(
        Effect.andThen(Effect.sleep("5 seconds")),
      ),
    ),
  );
  const start = (machine: StoredMachine) =>
    sidecars.has(machine.id)
      ? Effect.void
      : Effect.forkIn(Effect.forever(runSidecarOnce(machine)), scope).pipe(
          Effect.tap((fiber) => Effect.sync(() => sidecars.set(machine.id, fiber))),
          Effect.asVoid,
        );
  const stop = (id: AcpMachineId) =>
    Effect.suspend(() => {
      const running = sidecars.get(id);
      sidecars.delete(id);
      return running === undefined ? Effect.void : Fiber.interrupt(running);
    });

  const seedSettings = Effect.fn("AcpMachines.seedSettings")(function* (machine: MachineConfig) {
    const paths = yield* machinePaths(machine.id);
    const settings = (yield* fileSystem.exists(paths.settingsPath))
      ? yield* decodeSettings(yield* fileSystem.readFileString(paths.settingsPath))
      : {};
    const instances = yield* decodeInstances(settings.providerInstances ?? {});
    const host = yield* serverSettings.getSettings;
    yield* writeFileStringAtomically({
      filePath: paths.settingsPath,
      contents: yield* encodeSettings(acpMachineSettings(settings, instances, machine, host)),
    });
  });

  const mintPairingLink = (machine: StoredMachine) =>
    spawnAndCollect(command, self(machine, ["pair", "--label", machine.label], "pipe")).pipe(
      Effect.flatMap((result) => {
        const pairingUrl = result.stdout.match(/^Pairing URL: (\S+)$/m)?.[1];
        return pairingUrl === undefined
          ? Effect.fail(new AcpMachineError({ detail: `t3 pair exited with ${result.code}.` }))
          : Effect.succeed(pairingUrl);
      }),
      // The server needs a few seconds to start; pair refuses until it answers.
      Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
    );

  // Saves and removals rewrite one file, so they take turns.
  const writes = yield* Semaphore.make(1);

  yield* readStored.pipe(
    Effect.flatMap((machines) => Effect.forEach(machines, start, { discard: true })),
    Effect.ignore,
  );

  return AcpMachines.of({
    list: readStored.pipe(
      Effect.flatMap((machines) =>
        Effect.forEach(machines, ({ port: _port, env, ...machine }) =>
          readEnvironmentId(machine.id).pipe(
            Effect.map((environmentId) => ({
              ...machine,
              env: Object.fromEntries(Object.keys(env).map((name) => [name, null])),
              environmentId,
            })),
          ),
        ),
      ),
      Effect.map((machines) => ({ machines })),
    ),
    upsert: Effect.fn("AcpMachines.upsert")(function* (input) {
      const machine = yield* writes.withPermits(1)(
        Effect.gen(function* () {
          const stored = yield* readStored;
          const existing = stored.find((machine) => machine.id === input.id);
          const env: Record<string, string> = Object.create(null);
          for (const [name, value] of Object.entries(input.env)) {
            const resolved =
              value ??
              (existing && Object.hasOwn(existing.env, name) ? existing.env[name] : undefined);
            if (resolved === undefined) {
              return yield* new AcpMachineError({
                detail: "A saved environment variable is missing.",
              });
            }
            env[name] = resolved;
          }
          const config = { ...input, env };
          yield* seedSettings(config).pipe(
            Effect.catch(failWith(`Could not set up ${input.label}'s settings.`)),
          );
          const port =
            existing?.port ??
            (yield* net
              .reserveLoopbackPort()
              .pipe(Effect.catch(failWith(`Could not find a free port for ${input.label}.`))));
          const saved = { ...config, port };
          yield* writeStored([
            ...stored.filter((existing) => existing.id !== input.id),
            saved,
          ]).pipe(Effect.catch(failWith(`Could not save ${input.label}.`)));
          // The sidecar takes its label when it starts.
          if (existing !== undefined && existing.label !== input.label) yield* stop(input.id);
          yield* start(saved);
          return saved;
        }),
      );
      const pairingUrl = yield* mintPairingLink(machine).pipe(
        Effect.catch(failWith(`${machine.label}'s server did not start.`)),
      );
      return { environmentId: yield* readEnvironmentId(machine.id), pairingUrl };
    }, Effect.provide(context)),
    // Its folder stays, so threads come back if the machine is added again with the same id.
    remove: Effect.fn("AcpMachines.remove")(function* ({ id }) {
      yield* writes.withPermits(1)(
        readStored.pipe(
          Effect.flatMap((stored) => writeStored(stored.filter((machine) => machine.id !== id))),
          Effect.catch(failWith("Could not remove this machine.")),
          Effect.andThen(stop(id)),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(AcpMachines, make);
