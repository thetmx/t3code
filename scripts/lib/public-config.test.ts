// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_CLERK_JWT_TEMPLATE=template_root\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\nT3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_local\nT3CODE_CLERK_JWT_TEMPLATE=template_local\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\nT3CODE_RELAY_URL=https://local.example.test\n",
    );

    expect(
      loadRepoEnv({ baseEnv: { T3CODE_FEATURE_FLAGS: "connect" }, repoRoot }).T3CODE_RELAY_URL,
    ).toBe("https://local.example.test");
    expect(
      loadRepoEnv({
        baseEnv: {
          T3CODE_FEATURE_FLAGS: "connect",
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
          T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
          T3CODE_RELAY_URL: "https://ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
      VITE_CLERK_JWT_TEMPLATE: "template_ci",
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "template_ci",
      T3CODE_RELAY_URL: "https://ci.example.test",
      VITE_T3CODE_RELAY_URL: "https://ci.example.test",
    });
  });

  it("leaves out T3 Connect config unless the connect feature flag is on", () => {
    const repoRoot = makeTemporaryDirectory();
    const env = loadRepoEnv({
      baseEnv: {
        T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
        EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: "google_ci",
        T3CODE_RELAY_URL: "https://ci.example.test",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "relay",
      },
      repoRoot,
    });

    expect(Object.keys(env).filter((name) => /RELAY_URL|CLERK/.test(name))).toEqual([]);
    expect(env.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET).toBe("relay");
  });

  it.each([
    ["connect", true],
    ["connect,connect=false", false],
    ["connect=false,connect", true],
    ["connect,secret_providers=maybe", false],
    ["connect,secret_providers=TRUE", false],
    ["CONNECT", false],
    ["connect=TRUE", false],
    ["connect,typo=zzz", true],
    ["connect,github_app_client_id=x", true],
  ])("reads T3CODE_FEATURE_FLAGS=%s as the server does", (flags, enabled) => {
    const env = loadRepoEnv({
      baseEnv: { T3CODE_FEATURE_FLAGS: flags, T3CODE_RELAY_URL: "https://ci.example.test" },
      repoRoot: makeTemporaryDirectory(),
    });
    expect(env.T3CODE_RELAY_URL !== undefined).toBe(enabled);
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
