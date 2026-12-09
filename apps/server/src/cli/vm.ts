import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as VirtualMachines from "../vm/VirtualMachines.ts";
import { baseDirFlag } from "./config.ts";

const envT3Home = Config.String("T3CODE_HOME").pipe(Config.option);

const runWithVirtualMachines = Effect.fn("vm.runWithVirtualMachines")(function* <A, E>(
  explicitBaseDir: Option.Option<string>,
  run: (machines: VirtualMachines.VirtualMachines["Service"]) => Effect.Effect<A, E>,
) {
  const { join } = yield* Path.Path;
  const envHome = Option.filter(yield* envT3Home, (value) => value.trim().length > 0);
  const configuredBaseDir = Option.orElse(explicitBaseDir, () => envHome);
  const baseDir = yield* resolveBaseDir(Option.getOrUndefined(configuredBaseDir));
  const { stateDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
    baseDirIsExplicit: Option.isSome(configuredBaseDir),
  });
  return yield* VirtualMachines.VirtualMachines.pipe(
    Effect.flatMap(run),
    Effect.provide(
      VirtualMachines.layer({
        configPath: join(stateDir, "virtual-machine.json"),
        statePath: join(stateDir, "virtual-machine-state.json"),
      }).pipe(Layer.provide(ProcessRunner.layer)),
    ),
  );
});

const nameArgument = Argument.String("name").pipe(
  Argument.withDescription("Instance name, as shown by `t3 vm list`."),
);

const vmCreateCommand = Command.make("create", {
  baseDir: baseDirFlag,
  profile: Argument.String("profile").pipe(
    Argument.withDescription("Profile name in virtual-machine.json."),
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription("Instance name. Defaults to the profile name plus a random suffix."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Create a GCE instance from a profile and install its NixOS flake with nixos-anywhere.",
  ),
  Command.withHandler((flags) =>
    runWithVirtualMachines(flags.baseDir, (machines) =>
      Effect.gen(function* () {
        const record = yield* machines.create({
          profile: flags.profile,
          name: Option.getOrUndefined(flags.name),
        });
        yield* Console.log(
          `\n${record.name} is ready in ${record.project}/${record.zone}.\nShell: gcloud compute ssh ${record.name} --project=${record.project} --zone=${record.zone} --tunnel-through-iap\n`,
        );
      }),
    ),
  ),
);

const encodeListing = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.toEncoded(Schema.Unknown))),
);

const vmListCommand = Command.make("list", {
  baseDir: baseDirFlag,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON instead of human-readable output."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("List machines created by t3 vm, with their live GCE status."),
  Command.withHandler((flags) =>
    runWithVirtualMachines(flags.baseDir, (machines) =>
      Effect.gen(function* () {
        const listings = yield* machines.list();
        if (flags.json) {
          return yield* Console.log(yield* encodeListing(listings).pipe(Effect.orDie));
        }
        if (listings.length === 0) return yield* Console.log("No virtual machines.\n");
        yield* Console.log(
          `${listings
            .map(
              ({ record, instance }) =>
                `${record.name} (${record.profile})\n  ${record.status}, gce ${instance?.status ?? "missing"}${instance?.internalIp ? `, ${instance.internalIp}` : ""}\n  ${record.project}/${record.zone}, created ${record.createdAt}\n  ${record.flake}`,
            )
            .join("\n\n")}\n`,
        );
      }),
    ),
  ),
);

const vmDeleteCommand = Command.make("delete", { baseDir: baseDirFlag, name: nameArgument }).pipe(
  Command.withDescription("Delete a machine created by t3 vm, including its boot disk."),
  Command.withHandler((flags) =>
    runWithVirtualMachines(flags.baseDir, (machines) =>
      Effect.gen(function* () {
        yield* machines.remove({ name: flags.name });
        yield* Console.log(`Deleted ${flags.name}.\n`);
      }),
    ),
  ),
);

export const vmCommand = Command.make("vm").pipe(
  Command.withDescription("Create, list and delete NixOS virtual machines on Google Cloud."),
  Command.withSubcommands([vmCreateCommand, vmListCommand, vmDeleteCommand]),
);
