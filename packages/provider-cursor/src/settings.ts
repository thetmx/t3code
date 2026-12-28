import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const CursorSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    transport: Schema.Literals(["sdk", "acp"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("sdk" as const)),
      Schema.annotateKey({
        title: "Connection",
        description:
          "SDK signs in through T3 Code. CLI (ACP) runs `cursor-agent acp` with the CLI's own login.",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "sdk", label: "SDK" },
            { value: "acp", label: "CLI (ACP)" },
          ],
        },
      }),
    ),
    binaryPath: Schema.optionalKey(TrimmedString).pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the cursor-agent binary.",
        providerSettingsForm: {
          placeholder: "cursor-agent",
          clearWhenEmpty: "omit",
          visibleWhen: { field: "transport", values: ["acp"] },
        },
      }),
    ),
    // Preserve V1 CLI fields when V2's SDK rewrites shared settings.
    apiEndpoint: Schema.optionalKey(TrimmedString).pipe(
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["transport", "binaryPath"],
  },
);
export type CursorSettings = typeof CursorSettings.Type;
