import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AcpMachine, AcpMachineConfig } from "@t3tools/contracts/acpMachines";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { connectPairing } from "../../connection/onboarding";
import { acpMachinesList, acpMachinesRemove, acpMachinesUpsert } from "../../state/acpMachines";
import { useEnvironment } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";

type CommandResult = Parameters<typeof squashAtomCommandFailure>[0];

function useFailureMessage() {
  const gt = useGT();
  const m = useMessages();
  return (result: CommandResult) => {
    const cause = squashAtomCommandFailure(result);
    return cause instanceof Error
      ? (thrownErrorMessage(cause, m) ?? cause.message)
      : gt`Couldn't change this setting.`;
  };
}

/** Saves the machine, which starts its server, then pairs with it unless already connected. */
function useSaveAndConnect(hostEnvironmentId: EnvironmentId) {
  const upsert = useAtomCommand(acpMachinesUpsert, { reportFailure: false });
  const pair = useAtomCommand(connectPairing, { reportFailure: false });
  const failureMessage = useFailureMessage();
  return async (config: AcpMachineConfig, connected: boolean): Promise<string | null> => {
    const saved = await upsert({ environmentId: hostEnvironmentId, input: config });
    if (saved._tag === "Failure") {
      return isAtomCommandInterrupted(saved) ? null : failureMessage(saved);
    }
    if (connected || saved._tag !== "Success") return null;
    const paired = await pair({
      pairingUrl: saved.value.pairingUrl,
      ...(saved.value.environmentId === null
        ? {}
        : { expectedEnvironmentId: saved.value.environmentId }),
    });
    return paired._tag === "Failure" && !isAtomCommandInterrupted(paired)
      ? failureMessage(paired)
      : null;
  };
}

// Runs each ACP machine as a second server on this computer, then pairs with it.
export function AcpMachinesSettings({
  hostEnvironmentId,
}: {
  readonly hostEnvironmentId: EnvironmentId;
}) {
  const gt = useGT();
  const listAtom = acpMachinesList({ environmentId: hostEnvironmentId, input: {} });
  const list = useAtomValue(listAtom);
  const refresh = useAtomRefresh(listAtom);
  const [editing, setEditing] = useState<AcpMachine | "new" | null>(null);
  if (!AsyncResult.isSuccess(list)) return null;

  return (
    <>
      <SettingsRow
        title={gt`ACP machines`}
        description={gt`Add an environment whose agent is an ACP command, for agents that work on another machine such as a cloud agent platform. It runs beside this computer's server.`}
        control={
          <Button size="sm" variant="outline" onClick={() => setEditing("new")}>
            <T>Add</T>
          </Button>
        }
      />
      {list.value.machines.map((machine) => (
        <AcpMachineRow
          key={machine.id}
          hostEnvironmentId={hostEnvironmentId}
          machine={machine}
          onEdit={() => setEditing(machine)}
          onChanged={refresh}
        />
      ))}
      <Dialog open={editing !== null} onOpenChange={(open) => (open ? null : setEditing(null))}>
        <DialogPopup className="max-w-lg">
          {editing === null ? null : (
            <AcpMachineForm
              hostEnvironmentId={hostEnvironmentId}
              machine={editing === "new" ? null : editing}
              takenIds={list.value.machines.map((machine) => machine.id)}
              onSaved={() => {
                setEditing(null);
                refresh();
              }}
            />
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}

function AcpMachineRow({
  hostEnvironmentId,
  machine,
  onEdit,
  onChanged,
}: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly machine: AcpMachine;
  readonly onEdit: () => void;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const connected = useEnvironment(machine.environmentId) !== null;
  const saveAndConnect = useSaveAndConnect(hostEnvironmentId);
  const remove = useAtomCommand(acpMachinesRemove, { reportFailure: false });
  const removeEnvironment = useAtomCommand(environmentCatalog.remove, { reportFailure: false });
  const failureMessage = useFailureMessage();
  const [isUpdating, setIsUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { environmentId: _environmentId, ...config } = machine;
  const connect = async () => {
    setIsUpdating(true);
    setError(null);
    setError(await saveAndConnect(config, false));
    onChanged();
    setIsUpdating(false);
  };

  const removeMachine = async () => {
    setIsUpdating(true);
    setError(null);
    if (machine.environmentId !== null && connected) {
      const removed = await removeEnvironment(machine.environmentId);
      if (removed._tag === "Failure" && !isAtomCommandInterrupted(removed)) {
        setError(failureMessage(removed));
        setIsUpdating(false);
        return;
      }
    }
    const result = await remove({ environmentId: hostEnvironmentId, input: { id: machine.id } });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(failureMessage(result));
    }
    onChanged();
    setIsUpdating(false);
  };

  const command = [machine.command, ...machine.args].join(" ");
  return (
    <SettingsRow
      title={machine.label}
      description={
        connected
          ? gt`Runs ${{ command }} as an environment of its own.`
          : gt`Runs ${{ command }} on this computer, but this app isn't connected to it.`
      }
      status={error ? <span className="block text-destructive">{error}</span> : null}
      control={
        <div className="flex items-center gap-2">
          {connected ? null : (
            <Button
              size="sm"
              variant="outline"
              disabled={isUpdating}
              onClick={() => void connect()}
            >
              {isUpdating ? <Spinner size="sm" /> : null}
              <T>Connect</T>
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={isUpdating} onClick={onEdit}>
            <T>Edit</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={isUpdating}
            onClick={() => void removeMachine()}
          >
            <T>Remove</T>
          </Button>
        </div>
      }
    />
  );
}

const ENV_LINE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

// Named after its label, so adding a removed machine again under that name brings its threads back.
function machineIdFor(label: string, taken: ReadonlyArray<string>) {
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "machine";
  let id = slug;
  for (let n = 2; taken.includes(id); n += 1) id = `${slug}-${n}`;
  return id;
}

// The popup unmounts when closed, so each open starts from the saved machine.
function AcpMachineForm({
  hostEnvironmentId,
  machine,
  takenIds,
  onSaved,
}: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly machine: AcpMachine | null;
  readonly takenIds: ReadonlyArray<string>;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const connected = useEnvironment(machine?.environmentId ?? null) !== null;
  const saveAndConnect = useSaveAndConnect(hostEnvironmentId);
  const [label, setLabel] = useState(machine?.label ?? "");
  const [command, setCommand] = useState(machine?.command ?? "");
  const [args, setArgs] = useState(machine?.args ?? []);
  const [env, setEnv] = useState(Object.keys(machine?.env ?? {}).join("\n"));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const envLines = env.split("\n").filter((line) => line.trim().length > 0);
  const badEnvLine = envLines.find(
    (line) => !ENV_LINE.test(line) && !Object.hasOwn(machine?.env ?? {}, line),
  );
  const canSave =
    !saving && label.trim().length > 0 && command.trim().length > 0 && badEnvLine === undefined;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    const failure = await saveAndConnect(
      {
        id: machine?.id ?? machineIdFor(label.trim(), takenIds),
        label: label.trim(),
        command: command.trim(),
        args,
        env: Object.fromEntries(
          envLines.map((line) => {
            const match = ENV_LINE.exec(line);
            return match === null ? [line, null] : [match[1]!, match[2]!];
          }),
        ),
      },
      connected,
    );
    setSaving(false);
    if (failure === null) onSaved();
    else setError(failure);
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          {machine === null ? <T>Add ACP machine</T> : <T>Edit ACP machine</T>}
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="acp-machine-label">
              <T>Name</T>
            </Label>
            <Input
              id="acp-machine-label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder={gt`Cloud agents`}
              disabled={saving}
              autoFocus
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="acp-machine-command">
              <T>ACP command</T>
            </Label>
            <Input
              id="acp-machine-command"
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              placeholder="my-agent-acp"
              disabled={saving}
            />
            <p className="text-sm text-muted-foreground">
              <T>An executable on this computer that speaks ACP over stdio.</T>
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="acp-machine-args">
              <T>Arguments</T>
            </Label>
            <Textarea
              id="acp-machine-args"
              value={args.join("\n")}
              onChange={(event) =>
                setArgs(event.target.value === "" ? [] : event.target.value.split("\n"))
              }
              placeholder={gt`One per line`}
              rows={2}
              disabled={saving}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="acp-machine-env">
              <T>Environment variables</T>
            </Label>
            <Textarea
              id="acp-machine-env"
              value={env}
              onChange={(event) => setEnv(event.target.value)}
              // oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable syntax
              placeholder="NAME=value"
              rows={2}
              disabled={saving}
            />
            {machine && Object.keys(machine.env).length > 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>Leave a name alone to keep its saved value. Use NAME=value to replace it.</T>
              </p>
            ) : null}
            {badEnvLine === undefined ? null : (
              <p className="text-sm text-destructive">{gt`Use NAME=value on each line.`}</p>
            )}
          </div>
          {error === null ? null : <p className="text-sm text-destructive">{error}</p>}
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={!canSave}>
          {saving ? <Spinner size="sm" /> : null}
          {saving ? gt`Starting…` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}
