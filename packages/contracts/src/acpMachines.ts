import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceEnvironmentVariableName } from "./providerInstance.ts";

/** Names the machine's folder under the server's base directory, so it stays path-safe. */
export const AcpMachineId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/));
export type AcpMachineId = typeof AcpMachineId.Type;

/** An ACP agent command that runs as an environment of its own, for agents that work elsewhere. */
export const AcpMachineConfig = Schema.Struct({
  id: AcpMachineId,
  label: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  // A listed variable has no value on the wire. Sending null keeps its saved value.
  env: Schema.Record(ProviderInstanceEnvironmentVariableName, Schema.NullOr(Schema.String)),
});
export type AcpMachineConfig = typeof AcpMachineConfig.Type;

export const AcpMachine = Schema.Struct({
  ...AcpMachineConfig.fields,
  environmentId: Schema.NullOr(EnvironmentId),
});
export type AcpMachine = typeof AcpMachine.Type;

export const AcpMachineList = Schema.Struct({ machines: Schema.Array(AcpMachine) });
export type AcpMachineList = typeof AcpMachineList.Type;

/** Saving also starts the machine and returns a fresh link the client pairs with. */
export const AcpMachineUpsertResult = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  pairingUrl: Schema.String,
});
export type AcpMachineUpsertResult = typeof AcpMachineUpsertResult.Type;

export const AcpMachineRemoveInput = Schema.Struct({ id: AcpMachineId });
export type AcpMachineRemoveInput = typeof AcpMachineRemoveInput.Type;

export class AcpMachineError extends Schema.TaggedError<AcpMachineError>()("AcpMachineError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
