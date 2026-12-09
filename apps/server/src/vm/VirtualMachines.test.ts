import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as VirtualMachines from "./VirtualMachines.ts";

const profile = {
  flake: "github:example/infra#agent",
  gcp: { project: "playground", zone: "us-central1-a" },
  machine: { type: "e2-standard-4" },
  files: [
    {
      destination: "/var/lib/t3-vm/secrets/github-token",
      gcpSecret: "github-token",
      mode: "0400",
      owner: "1000:100",
    },
  ],
};

const result = (stdout: string, code = 0, stderr = "") => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

interface StagedFile {
  readonly contents: string;
  readonly mode: number;
}

/** Fakes gcloud, ssh and nixos-anywhere; the filesystem is real. */
const setup = Effect.fn(function* (options: {
  readonly installExitCode?: number;
  readonly instances?: string;
  readonly deleteStderr?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-test-" });
  const configPath = path.join(dir, "virtual-machine.json");
  const statePath = path.join(dir, "virtual-machine-state.json");
  yield* fs.writeFileString(configPath, JSON.stringify({ profiles: { agent: profile } }));

  const gcloudCalls: Array<ReadonlyArray<string>> = [];
  const installs: Array<{
    readonly args: ReadonlyArray<string>;
    readonly rootMode: number;
    readonly files: Record<string, StagedFile>;
  }> = [];

  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        if (input.command === "ssh-keygen") {
          const keyPath = input.args[input.args.indexOf("-f") + 1]!;
          yield* fs
            .writeFileString(`${keyPath}.pub`, "ssh-ed25519 AAAA t3-install\n")
            .pipe(Effect.orDie);
          return result("");
        }
        if (input.command === "ssh") return result("");
        gcloudCalls.push(input.args);
        const [group, , verb] = input.args;
        if (group === "secrets") return result("ghp_secret");
        if (verb === "list") return result(options.instances ?? "[]");
        if (verb === "delete" && options.deleteStderr !== undefined) {
          return result("", 1, options.deleteStderr);
        }
        return result("");
      }),
  });

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
      const root = args[args.indexOf("--extra-files") + 1]!;
      const files: Record<string, StagedFile> = {};
      for (const relative of yield* fs.readDirectory(root, { recursive: true })) {
        const info = yield* fs.stat(path.join(root, relative));
        if (info.type !== "File") continue;
        files[`/${relative}`] = {
          contents: yield* fs.readFileString(path.join(root, relative)),
          mode: info.mode & 0o777,
        };
      }
      const rootMode = (yield* fs.stat(root)).mode & 0o777;
      installs.push({ args, rootMode, files });
      const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(options.installExitCode ?? 0));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }).pipe(Effect.orDie),
  );

  const machines = yield* VirtualMachines.VirtualMachines.pipe(
    Effect.provide(VirtualMachines.layer({ configPath, statePath })),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  return { machines, gcloudCalls, installs };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("VirtualMachines", (it) => {
  it.effect("creates a private instance and stages secrets for the flake install", () =>
    Effect.gen(function* () {
      const { machines, gcloudCalls, installs } = yield* setup({});
      const record = yield* machines.create({ profile: "agent", name: "agent-one" });

      assert.strictEqual(record.status, "ready");
      const create = gcloudCalls.find((args) => args[2] === "create")!;
      assert.include(create, "--no-address");
      assert.include(
        create,
        "--metadata=ssh-keys=t3-install:ssh-ed25519 AAAA t3-install,block-project-ssh-keys=TRUE",
      );

      const [install] = installs;
      assert.strictEqual(install!.rootMode, 0o755);
      assert.deepStrictEqual(install!.files, {
        "/var/lib/t3-vm/secrets/github-token": { contents: "ghp_secret", mode: 0o400 },
      });
      const chown = install!.args.indexOf("--chown");
      assert.deepStrictEqual(install!.args.slice(chown, chown + 3), [
        "--chown",
        "/var/lib/t3-vm/secrets/github-token",
        "1000:100",
      ]);
      // Nix receives these through NIX_SSHOPTS, which splits on whitespace.
      const sshOptions = install!.args.filter(
        (_, index) => install!.args[index - 1] === "--ssh-option",
      );
      assert.isNotEmpty(sshOptions);
      for (const option of sshOptions) assert.notMatch(option, /\s/);

      const [listing] = yield* machines.list();
      assert.strictEqual(listing!.record.status, "ready");
    }),
  );

  it.effect("keeps a failed install listed so it can be deleted", () =>
    Effect.gen(function* () {
      const { machines } = yield* setup({ installExitCode: 1 });
      const error = yield* machines
        .create({ profile: "agent", name: "agent-one" })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "VirtualMachineStepError");

      const [listing] = yield* machines.list();
      assert.strictEqual(listing!.record.status, "failed");
    }),
  );

  it.effect("lists live status and forgets machines GCP already deleted", () =>
    Effect.gen(function* () {
      const { machines } = yield* setup({
        instances: JSON.stringify([
          { name: "agent-one", status: "RUNNING", networkInterfaces: [{ networkIP: "10.0.0.2" }] },
        ]),
        deleteStderr: "ERROR: The resource 'agent-two' was not found",
      });
      yield* machines.create({ profile: "agent", name: "agent-one" });
      yield* machines.create({ profile: "agent", name: "agent-two" });

      const listings = yield* machines.list();
      assert.deepStrictEqual(
        listings.map(({ record, instance }) => [record.name, instance]),
        [
          ["agent-one", { status: "RUNNING", internalIp: "10.0.0.2" }],
          ["agent-two", null],
        ],
      );

      yield* machines.remove({ name: "agent-two" });
      assert.deepStrictEqual(
        (yield* machines.list()).map(({ record }) => record.name),
        ["agent-one"],
      );
    }),
  );
});
