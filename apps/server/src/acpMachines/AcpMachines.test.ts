import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { acpMachineSettings } from "./AcpMachines.ts";

describe("acpMachineSettings", () => {
  it("leaves the machine's remote ACP command as the only provider and keeps the rest", () => {
    const settings = acpMachineSettings(
      { theme: "dark" },
      {
        [ProviderInstanceId.make("acp-machine")]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          config: { customModels: ["x"], commandPath: "old-agent" },
        },
      },
      {
        id: "cloud",
        label: "Cloud agents",
        command: "cloud-acp",
        args: ["--acp"],
        env: { CLOUD_PROFILE: "work" },
      },
      {
        worktreeReuse: { enabled: true, maxStandby: 3, standbyHours: 72 },
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeAfterDays: 5 },
      },
    );
    const instances = Object.entries(settings.providerInstances);
    expect(instances.filter(([, instance]) => instance.enabled !== false)).toEqual([
      [
        "acp-machine",
        {
          driver: "acpRegistry",
          displayName: "Cloud agents",
          enabled: true,
          environment: [{ name: "CLOUD_PROFILE", value: "work", sensitive: true }],
          config: {
            customModels: ["x"],
            source: "local",
            commandPath: "cloud-acp",
            commandArgs: ["--acp"],
            remote: true,
          },
        },
      ],
    ]);
    expect(instances.length).toBeGreaterThan(1);
    expect(settings).toMatchObject({
      theme: "dark",
      worktreeReuse: { enabled: true, standbyHours: 72 },
      storageCleanup: { worktreeAfterDays: 5 },
      defaultModelSelection: { instanceId: "acp-machine", model: "default" },
    });
  });
});
