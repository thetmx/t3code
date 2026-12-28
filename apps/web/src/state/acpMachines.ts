import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const acpMachinesList = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:acp-machines:list",
  tag: WS_METHODS.acpMachinesList,
});

export const acpMachinesUpsert = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:acp-machines:upsert",
  tag: WS_METHODS.acpMachinesUpsert,
});

export const acpMachinesRemove = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:acp-machines:remove",
  tag: WS_METHODS.acpMachinesRemove,
});
