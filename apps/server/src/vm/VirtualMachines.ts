import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { expandHomePath } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";

// GCE resource names: lowercase, start with a letter, at most 63 characters.
const MachineName = Schema.String.check(Schema.isPattern(/^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/));
const ProfileName = Schema.String.check(Schema.isPattern(/^[a-z]([-a-z0-9]{0,38}[a-z0-9])?$/));
const AbsolutePath = Schema.String.check(Schema.isPattern(/^\/[^\0]+$/));

const fileFields = {
  destination: AbsolutePath,
  mode: Schema.String.check(Schema.isPattern(/^0?[0-7]{3}$/)).pipe(
    Schema.withDecodingDefault(Effect.succeed("0600")),
  ),
  owner: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d+:\d+$/))),
};

const VirtualMachineFile = Schema.Union([
  Schema.Struct({ ...fileFields, localPath: Schema.String }),
  Schema.Struct({ ...fileFields, gcpSecret: Schema.String }),
]);

const VirtualMachineProfile = Schema.Struct({
  flake: Schema.String,
  gcp: Schema.Struct({
    project: Schema.String,
    zone: Schema.String,
    network: Schema.optionalKey(Schema.String),
    subnet: Schema.optionalKey(Schema.String),
    serviceAccount: Schema.optionalKey(Schema.String),
  }),
  machine: Schema.Struct({
    type: Schema.String,
    diskSizeGb: Schema.Int.pipe(Schema.withDecodingDefault(Effect.succeed(50))),
    imageProject: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("debian-cloud"))),
    imageFamily: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("debian-12"))),
  }),
  files: Schema.Array(VirtualMachineFile).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});

const VirtualMachineConfigFile = Schema.Struct({
  profiles: Schema.Record(ProfileName, VirtualMachineProfile),
});

const VirtualMachineRecord = Schema.Struct({
  name: MachineName,
  profile: ProfileName,
  project: Schema.String,
  zone: Schema.String,
  flake: Schema.String,
  status: Schema.Literals(["creating", "ready", "failed"]),
  createdAt: Schema.String,
});
export type VirtualMachineRecord = typeof VirtualMachineRecord.Type;

const VirtualMachineStateFile = Schema.Struct({
  machines: Schema.Array(VirtualMachineRecord),
});

const GcpInstances = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    status: Schema.String,
    networkInterfaces: Schema.optionalKey(
      Schema.Array(Schema.Struct({ networkIP: Schema.optionalKey(Schema.String) })),
    ),
  }),
);

const decodeConfig = Schema.decodeUnknownEffect(fromLenientJson(VirtualMachineConfigFile));
const decodeState = Schema.decodeUnknownEffect(fromLenientJson(VirtualMachineStateFile));
const encodeState = Schema.encodeEffect(fromJsonStringPretty(VirtualMachineStateFile));
const isMachineName = Schema.is(MachineName);
const decodeGcpInstances = Schema.decodeUnknownEffect(Schema.fromJsonString(GcpInstances));

export class VirtualMachineConfigError extends Schema.TaggedError<VirtualMachineConfigError>()(
  "VirtualMachineConfigError",
  { configPath: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `${this.configPath}: ${this.detail}`;
  }
}

export class VirtualMachineStateError extends Schema.TaggedError<VirtualMachineStateError>()(
  "VirtualMachineStateError",
  { statePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read or write ${this.statePath}.`;
  }
}

export class VirtualMachineNotFoundError extends Schema.TaggedError<VirtualMachineNotFoundError>()(
  "VirtualMachineNotFoundError",
  { machineName: Schema.String },
) {
  override get message(): string {
    return `No virtual machine named "${this.machineName}" was created by t3 vm. Run \`t3 vm list\` to see them.`;
  }
}

export class VirtualMachineNameTakenError extends Schema.TaggedError<VirtualMachineNameTakenError>()(
  "VirtualMachineNameTakenError",
  { machineName: Schema.String },
) {
  override get message(): string {
    return `A virtual machine named "${this.machineName}" already exists. Pick another --name or delete it first.`;
  }
}

export class VirtualMachineStepError extends Schema.TaggedError<VirtualMachineStepError>()(
  "VirtualMachineStepError",
  { step: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `Could not ${this.step}: ${this.detail}`;
  }
}

const isStepError = Schema.is(VirtualMachineStepError);

export interface VirtualMachineListing {
  readonly record: VirtualMachineRecord;
  /** Null when GCP no longer has the instance. */
  readonly instance: { readonly status: string; readonly internalIp: string | null } | null;
}

export type VirtualMachineError =
  | VirtualMachineConfigError
  | VirtualMachineStateError
  | VirtualMachineNotFoundError
  | VirtualMachineNameTakenError
  | VirtualMachineStepError;

export class VirtualMachines extends Context.Service<
  VirtualMachines,
  {
    readonly create: (input: {
      readonly profile: string;
      readonly name?: string | undefined;
    }) => Effect.Effect<VirtualMachineRecord, VirtualMachineError>;
    readonly list: () => Effect.Effect<ReadonlyArray<VirtualMachineListing>, VirtualMachineError>;
    readonly remove: (input: { readonly name: string }) => Effect.Effect<void, VirtualMachineError>;
  }
>()("t3/vm/VirtualMachines") {}

// The install user only exists for nixos-anywhere; the flake decides who can log in afterwards.
const INSTALL_USER = "t3-install";

const make = Effect.fn("VirtualMachines.make")(function* (paths: {
  readonly configPath: string;
  readonly statePath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { configPath, statePath } = paths;

  const runStep = Effect.fn("VirtualMachines.runStep")(function* (
    step: string,
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const result = yield* processRunner
      .run({ command, args })
      .pipe(
        Effect.mapError((cause) => new VirtualMachineStepError({ step, detail: cause.message })),
      );
    if (result.code !== 0) {
      return yield* new VirtualMachineStepError({
        step,
        detail: result.stderr.trim() || `${command} exited with ${result.code}`,
      });
    }
    return result.stdout;
  });

  const readProfile = Effect.fn("VirtualMachines.readProfile")(function* (profile: string) {
    const raw = yield* fs.readFileString(configPath).pipe(
      Effect.mapError(
        (cause) =>
          new VirtualMachineConfigError({
            configPath,
            detail:
              cause.reason._tag === "NotFound"
                ? "File not found. Create it with at least one profile."
                : String(cause),
          }),
      ),
    );
    const config = yield* decodeConfig(raw).pipe(
      Effect.mapError(
        (cause) => new VirtualMachineConfigError({ configPath, detail: cause.message }),
      ),
    );
    const selected = config.profiles[profile];
    if (selected === undefined) {
      const available = Object.keys(config.profiles).join(", ") || "none";
      return yield* new VirtualMachineConfigError({
        configPath,
        detail: `No profile "${profile}". Available: ${available}.`,
      });
    }
    return selected;
  });

  const readState = Effect.fn("VirtualMachines.readState")(
    function* () {
      if (!(yield* fs.exists(statePath))) return [];
      const raw = yield* fs.readFileString(statePath);
      return (yield* decodeState(raw)).machines;
    },
    Effect.mapError((cause) => new VirtualMachineStateError({ statePath, cause })),
  );

  const updateState = Effect.fn("VirtualMachines.updateState")(function* (
    update: (machines: ReadonlyArray<VirtualMachineRecord>) => ReadonlyArray<VirtualMachineRecord>,
  ) {
    const machines = update(yield* readState());
    yield* encodeState({ machines }).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath: statePath, contents: `${contents}\n` }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => new VirtualMachineStateError({ statePath, cause })),
    );
  });

  const setStatus = (name: string, status: VirtualMachineRecord["status"]) =>
    updateState((machines) =>
      machines.map((machine) => (machine.name === name ? { ...machine, status } : machine)),
    );

  // nixos-anywhere hands these to Nix in NIX_SSHOPTS, which splits on whitespace, so the IAP
  // tunnel lives in a script and the option stays a single word.
  const writeIapProxy = Effect.fn("VirtualMachines.writeIapProxy")(function* (
    name: string,
    gcp: typeof VirtualMachineProfile.Type.gcp,
    workDir: string,
  ) {
    const proxyPath = path.join(workDir, "iap-proxy");
    const args = [
      "compute",
      "start-iap-tunnel",
      name,
      "22",
      "--listen-on-stdin",
      `--project=${gcp.project}`,
      `--zone=${gcp.zone}`,
      "--verbosity=warning",
    ];
    yield* fs.writeFileString(
      proxyPath,
      `#!/bin/sh\nexec gcloud ${args.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ")}\n`,
      { mode: 0o700 },
    );
    return proxyPath;
  });

  const sshOptions = (proxyPath: string) => [
    `ProxyCommand=${proxyPath}`,
    // nixos-anywhere kexecs into an installer with new host keys mid-run.
    "StrictHostKeyChecking=no",
    "UserKnownHostsFile=/dev/null",
    "LogLevel=ERROR",
  ];

  // The staged tree's root maps onto the VM's `/`, so it must stay 0755; the 0700 parent keeps
  // secrets private on this machine.
  const stageFiles = Effect.fn("VirtualMachines.stageFiles")(function* (
    profile: typeof VirtualMachineProfile.Type,
    workDir: string,
  ) {
    const root = path.join(workDir, "root");
    yield* fs.makeDirectory(root, { mode: 0o755 });
    const chownArgs: string[] = [];
    for (const file of profile.files) {
      const target = path.join(root, file.destination);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o755 });
      if ("localPath" in file) {
        const source = yield* expandHomePath(file.localPath).pipe(
          Effect.provideService(Path.Path, path),
        );
        yield* fs.copyFile(source, target);
      } else {
        const secret = yield* runStep(`read secret ${file.gcpSecret}`, "gcloud", [
          "secrets",
          "versions",
          "access",
          "latest",
          `--secret=${file.gcpSecret}`,
          `--project=${profile.gcp.project}`,
        ]);
        yield* fs.writeFileString(target, secret, { mode: 0o600 });
      }
      yield* fs.chmod(target, Number.parseInt(file.mode, 8));
      if (file.owner !== undefined) chownArgs.push("--chown", file.destination, file.owner);
    }
    return { root, chownArgs };
  });

  const install = Effect.fn("VirtualMachines.install")(function* (
    name: string,
    profile: typeof VirtualMachineProfile.Type,
    keyPath: string,
    workDir: string,
  ) {
    const proxyPath = yield* writeIapProxy(name, profile.gcp, workDir);
    // The guest agent creates the install user from metadata shortly after boot.
    yield* runStep("reach the machine over IAP SSH", "ssh", [
      "-i",
      keyPath,
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=30",
      ...sshOptions(proxyPath).flatMap((option) => ["-o", option]),
      `${INSTALL_USER}@${name}`,
      "true",
    ]).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("10 seconds") }));

    const staged = profile.files.length > 0 ? yield* stageFiles(profile, workDir) : null;
    const args = [
      "run",
      "nixpkgs#nixos-anywhere",
      "--",
      "--flake",
      profile.flake,
      "--target-host",
      `${INSTALL_USER}@${name}`,
      "-i",
      keyPath,
      ...sshOptions(proxyPath).flatMap((option) => ["--ssh-option", option]),
      ...(staged === null ? [] : ["--extra-files", staged.root, ...staged.chownArgs]),
    ];
    const exitCode = yield* spawner
      .exitCode(
        ChildProcess.make("nix", args, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new VirtualMachineStepError({ step: "run nixos-anywhere", detail: String(cause) }),
        ),
      );
    if (exitCode !== 0) {
      return yield* new VirtualMachineStepError({
        step: "install the flake",
        detail: `nixos-anywhere exited with ${exitCode}`,
      });
    }
  }, Effect.scoped);

  const create: VirtualMachines["Service"]["create"] = Effect.fn("VirtualMachines.create")(
    function* (input) {
      const profile = yield* readProfile(input.profile);
      const suffix = (yield* random.uuidV4().pipe(Effect.orDie)).slice(0, 6);
      const name = input.name ?? `${input.profile}-${suffix}`;
      if (!isMachineName(name)) {
        return yield* new VirtualMachineConfigError({
          configPath,
          detail: `"${name}" is not a valid GCE instance name (lowercase letters, digits and dashes).`,
        });
      }
      if ((yield* readState()).some((machine) => machine.name === name)) {
        return yield* new VirtualMachineNameTakenError({ machineName: name });
      }

      const record: VirtualMachineRecord = {
        name,
        profile: input.profile,
        project: profile.gcp.project,
        zone: profile.gcp.zone,
        flake: profile.flake,
        status: "creating",
        createdAt: DateTime.formatIso(yield* DateTime.now),
      };
      // Record before creating, so an interrupted run still leaves something to delete.
      yield* updateState((machines) => [...machines, record]);

      const program = Effect.gen(function* () {
        const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-" });
        const keyPath = path.join(workDir, "install-key");
        yield* runStep("generate an install SSH key", "ssh-keygen", [
          "-t",
          "ed25519",
          "-N",
          "",
          "-q",
          "-C",
          INSTALL_USER,
          "-f",
          keyPath,
        ]);
        const publicKey = (yield* fs.readFileString(`${keyPath}.pub`)).trim();
        yield* runStep("create the GCE instance", "gcloud", [
          "compute",
          "instances",
          "create",
          name,
          `--project=${profile.gcp.project}`,
          `--zone=${profile.gcp.zone}`,
          `--machine-type=${profile.machine.type}`,
          `--image-project=${profile.machine.imageProject}`,
          `--image-family=${profile.machine.imageFamily}`,
          `--boot-disk-size=${profile.machine.diskSizeGb}GB`,
          ...(profile.gcp.network === undefined ? [] : [`--network=${profile.gcp.network}`]),
          ...(profile.gcp.subnet === undefined ? [] : [`--subnet=${profile.gcp.subnet}`]),
          ...(profile.gcp.serviceAccount === undefined
            ? []
            : [`--service-account=${profile.gcp.serviceAccount}`]),
          // Reached over IAP; egress needs Cloud NAT on the subnet.
          "--no-address",
          `--labels=t3-vm=true,t3-vm-profile=${input.profile}`,
          // Project-wide keys would let everyone with project SSH access onto the machine.
          `--metadata=ssh-keys=${INSTALL_USER}:${publicKey},block-project-ssh-keys=TRUE`,
        ]);
        yield* install(name, profile, keyPath, workDir);
      }).pipe(
        Effect.scoped,
        Effect.mapError((cause) =>
          isStepError(cause)
            ? cause
            : new VirtualMachineStepError({ step: "prepare the install", detail: String(cause) }),
        ),
      );

      yield* program.pipe(Effect.tapError(() => setStatus(name, "failed").pipe(Effect.ignore)));
      yield* setStatus(name, "ready");
      return { ...record, status: "ready" as const };
    },
  );

  const list: VirtualMachines["Service"]["list"] = Effect.fn("VirtualMachines.list")(function* () {
    const machines = yield* readState();
    const projects = [...new Set(machines.map((machine) => machine.project))];
    const instancesByProject = new Map(
      yield* Effect.forEach(
        projects,
        Effect.fnUntraced(function* (project) {
          const stdout = yield* runStep(`list instances in ${project}`, "gcloud", [
            "compute",
            "instances",
            "list",
            `--project=${project}`,
            "--filter=labels.t3-vm=true",
            "--format=json(name,status,networkInterfaces[].networkIP)",
          ]);
          const instances = yield* decodeGcpInstances(stdout).pipe(
            Effect.mapError(
              (cause) =>
                new VirtualMachineStepError({ step: "read gcloud output", detail: cause.message }),
            ),
          );
          return [project, instances] as const;
        }),
        { concurrency: "unbounded" },
      ),
    );
    return machines.map((record) => {
      const instance = instancesByProject
        .get(record.project)
        ?.find((candidate) => candidate.name === record.name);
      return {
        record,
        instance:
          instance === undefined
            ? null
            : {
                status: instance.status,
                internalIp: instance.networkInterfaces?.[0]?.networkIP ?? null,
              },
      };
    });
  });

  const remove: VirtualMachines["Service"]["remove"] = Effect.fn("VirtualMachines.remove")(
    function* (input) {
      const record = (yield* readState()).find((machine) => machine.name === input.name);
      if (record === undefined)
        return yield* new VirtualMachineNotFoundError({ machineName: input.name });
      yield* runStep("delete the GCE instance", "gcloud", [
        "compute",
        "instances",
        "delete",
        record.name,
        `--project=${record.project}`,
        `--zone=${record.zone}`,
        "--quiet",
      ]).pipe(
        Effect.catchIf(
          (error) => /was not found|notFound/i.test(error.detail),
          () => Effect.void,
        ),
      );
      yield* updateState((machines) => machines.filter((machine) => machine.name !== record.name));
    },
  );

  return VirtualMachines.of({ create, list, remove });
});

export const layer = (paths: { readonly configPath: string; readonly statePath: string }) =>
  Layer.effect(VirtualMachines, make(paths));
