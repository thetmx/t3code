import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { BrowserImportSource, DesktopPreviewImportCookiesInputSchema } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { Session } from "electron";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Cipher from "effect/crypto/Cipher";
import * as Digest from "effect/crypto/Digest";
import * as Kdf from "effect/crypto/Kdf";
import { vi } from "vite-plus/test";

import * as BrowserSession from "../BrowserSession.ts";
import { readManagedPolicyFile } from "@t3tools/shared/managedPolicyFile";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as BrowserImport from "./BrowserImport.ts";
import { LinuxBrowserSecretPath } from "./LinuxBrowserSecret.ts";
import { BROWSER_IMPORT_SOURCES, sourcePathContext } from "./Sources.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const helium = BROWSER_IMPORT_SOURCES.find((source) => source.id === "helium")!;
const encodeImportSource = Schema.encodeSync(BrowserImportSource);
const decodeDesktopImportInput = Schema.decodeUnknownSync(DesktopPreviewImportCookiesInputSchema);
const chromiumKeychainSecret = "fixture-chromium-keychain-secret";

vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    readonly getPassword: () => Promise<string | undefined>;

    constructor(service: string, account: string) {
      this.getPassword = async () =>
        service === "Chromium Safe Storage" && account === "Chromium"
          ? chromiumKeychainSecret
          : undefined;
    }
  },
}));

const cookie = {
  url: "https://rejected.example/path",
  name: "session",
  value: "value",
  domain: undefined,
  path: "/",
  secure: true,
  httpOnly: true,
  expirationDate: undefined,
  sameSite: "lax" as const,
};

const layerRejectedBeforeSession = Layer.succeed(
  BrowserSession.BrowserSession,
  BrowserSession.BrowserSession.of({
    getPartition: () => Effect.die("getPartition must not be reached"),
    isPartition: () => false,
    getSession: () => Effect.die("getSession must not be reached"),
    clearCookies: () => Effect.die("clearCookies must not be reached"),
    cookiesCleared: () => Effect.die("cookiesCleared must not be reached"),
    clearCache: () => Effect.die("clearCache must not be reached"),
  }),
);

const FLAG_ON = "browser_cookie_import";

const withImporter = Effect.fnUntraced(function* (featureFlags = FLAG_ON) {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-import-" });
  const environment: NodeJS.ProcessEnv = { HOME: home, T3CODE_FEATURE_FLAGS: featureFlags };
  const layerEnvironment = Layer.succeed(HostProcess.Environment, environment);
  const context = yield* sourcePathContext.pipe(
    Effect.provideService(HostProcess.Environment, { HOME: home }),
    Effect.provideService(HostProcess.Platform, "darwin"),
  );
  const root = helium.userDataDirectory(context);
  if (root === undefined) throw new Error("Helium has no macOS user-data directory");
  yield* fileSystem.makeDirectory(`${root}/Default`, { recursive: true });
  yield* fileSystem.writeFileString(`${root}/Default/Cookies`, "db");

  const importer = yield* BrowserImport.BrowserImport.pipe(
    Effect.provide(
      BrowserImport.layer.pipe(
        Layer.provide(layerRejectedBeforeSession),
        Layer.provide(DesktopManagedPolicy.layerTest()),
        Layer.provide(layerEnvironment),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/Applications/T3 Code.app")),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
  return { importer, home, root, environment };
});

describe("BrowserImport.importCookies", () => {
  it.effect.each([
    { platform: "linux", cookiePath: "Cookies", directory: "Default" },
    { platform: "linux", cookiePath: "Network/Cookies", directory: "Default" },
    { platform: "darwin", cookiePath: "Network/Cookies", directory: "Default" },
    { platform: "linux", cookiePath: "Cookies", directory: "Whitespace profile " },
  ] as const)(
    "discovers and imports Chromium cookies on $platform from $cookiePath in '$directory'",
    ({ platform, cookiePath, directory }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-chromium-" });
        const root =
          platform === "darwin"
            ? `${home}/Library/Application Support/Chromium`
            : `${home}/.config/chromium`;
        yield* fileSystem.makeDirectory(`${root}/${directory}/Network`, { recursive: true });
        yield* fileSystem.writeFileString(
          `${root}/Local State`,
          JSON.stringify({ profile: { info_cache: { [directory]: { name: "Personal" } } } }),
        );
        const kdf = yield* Kdf.Kdf;
        const cipher = yield* Cipher.Cipher;
        const keyBytes = yield* kdf.derive(
          Kdf.pbkdf2({ hash: Digest.sha1, iterations: platform === "darwin" ? 1003 : 1 }),
          Buffer.from(platform === "darwin" ? chromiumKeychainSecret : "peanuts"),
          { salt: Buffer.from("saltysalt"), length: 16 },
        );
        const key = yield* Cipher.key(Cipher.aes128Cbc, keyBytes);
        const ciphertext = yield* cipher.encrypt(key, Buffer.from("fixture-session"), {
          iv: Buffer.alloc(16, 0x20),
        });
        const value = Buffer.concat([Buffer.from("v10"), ciphertext]);
        yield* Effect.sync(() => {
          using database = new NodeSqlite.DatabaseSync(`${root}/${directory}/${cookiePath}`);
          database.exec(`
            create table meta (key text primary key, value text not null);
            insert into meta values ('version', '23');
            create table cookies (
              host_key text, name text, value text, encrypted_value blob, path text,
              expires_utc integer, is_secure integer, is_httponly integer, samesite integer,
              top_frame_site_key text not null default ''
            );
          `);
          database
            .prepare("insert into cookies values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run("chromium.example", "session", "", value, "/", 0, 1, 1, 1, "");
        });

        const written: Electron.CookiesSetDetails[] = [];
        let flushed = false;
        const session = {
          cookies: {
            set: (cookie: Electron.CookiesSetDetails) => {
              written.push(cookie);
              return Promise.resolve();
            },
            flushStore: () => {
              flushed = true;
              return Promise.resolve();
            },
          },
        } as unknown as Session;
        const importer = yield* BrowserImport.BrowserImport.pipe(
          Effect.provide(
            BrowserImport.layer.pipe(
              Layer.provide(
                Layer.succeed(BrowserSession.BrowserSession, {
                  getPartition: () => Effect.die("getPartition must not be reached"),
                  isPartition: () => false,
                  getSession: () => Effect.succeed(session),
                  clearCookies: () => Effect.die("clearCookies must not be reached"),
                  cookiesCleared: () => Effect.die("cookiesCleared must not be reached"),
                  clearCache: () => Effect.die("clearCache must not be reached"),
                }),
              ),
              Layer.provide(DesktopManagedPolicy.layerTest()),
              Layer.provide(
                Layer.succeed(HostProcess.Environment, {
                  HOME: home,
                  T3CODE_FEATURE_FLAGS: FLAG_ON,
                }),
              ),
              Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
              Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/fixture/t3code")),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
        const source = (yield* importer.listSources).find(
          (candidate) => candidate.id === "chromium",
        );
        assert.isDefined(source);
        const listed = encodeImportSource(source!);
        const input = decodeDesktopImportInput({
          environmentId: "env1",
          sourceId: listed.id,
          sourceProfileDirectory: listed.profiles[0]?.directory,
          targetProfileId: "default",
        });
        assert.deepEqual(
          yield* importer.importCookies({
            input,
            scope: "persist:t3code-preview-test",
            persistent: true,
          }),
          { imported: 1, skipped: 0, skippedDomains: [] },
        );
        assert.deepEqual(listed, {
          id: "chromium",
          name: "Chromium",
          profiles: [{ directory, name: "Personal", cookieCount: 1 }],
        });
        assert.deepEqual(written, [
          {
            url: "https://chromium.example/",
            name: "session",
            value: "fixture-session",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "lax",
          },
        ]);
        assert.isTrue(flushed);
      }).pipe(
        Effect.provideService(LinuxBrowserSecretPath, undefined),
        Effect.provide([NodeServices.layer, NodeCrypto.layerKdf, NodeCrypto.layerCipher]),
        Effect.scoped,
      ),
  );

  it.effect("rejects a source profile the browser never reported", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { importer, home } = yield* withImporter();

      yield* fileSystem.makeDirectory(`${home}/secrets`, { recursive: true });
      yield* fileSystem.writeFileString(`${home}/secrets/Cookies`, "not-a-db");

      const error = yield* importer
        .importCookies({
          input: {
            sourceId: "helium",
            sourceProfileDirectory: "../../../../secrets",
            targetProfileId: "default",
          },
          scope: "persist:t3code-preview-test",
          persistent: true,
        })
        .pipe(Effect.flip);

      assert.instanceOf(error, BrowserImport.BrowserImportFailedError);
      assert.equal(error.reason, "unknownSourceProfile");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("lists and imports nothing unless the browser_cookie_import flag is on", () =>
    Effect.gen(function* () {
      const { importer, environment } = yield* withImporter("");

      assert.deepEqual(yield* importer.listSources, []);
      const error = yield* importer
        .importCookies({
          input: {
            sourceId: "helium",
            sourceProfileDirectory: "Default",
            targetProfileId: "default",
          },
          scope: "persist:t3code-preview-test",
          persistent: true,
        })
        .pipe(Effect.flip);
      assert.instanceOf(error, BrowserImport.BrowserImportDisabledError);

      // Shell discovery sets the flags in the same environment after startup.
      environment.T3CODE_FEATURE_FLAGS = FLAG_ON;
      assert.isNotEmpty(yield* importer.listSources);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BrowserImport.syncCookies", () => {
  it.effect.skipIf(!symlinksSupported)(
    "imports from a running browser once per partition and source",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-sync-" });
        const root = `${home}/.config/chromium`;
        yield* fileSystem.makeDirectory(`${root}/Default`, { recursive: true });
        yield* fileSystem.symlink("host-that-does-not-exist-1234", `${root}/SingletonLock`);
        yield* Effect.sync(() => {
          using database = new NodeSqlite.DatabaseSync(`${root}/Default/Cookies`);
          database.exec(`
            create table meta (key text primary key, value text not null);
            insert into meta values ('version', '23');
            create table cookies (
              host_key text, name text, value text, encrypted_value blob, path text,
              expires_utc integer, is_secure integer, is_httponly integer, samesite integer,
              top_frame_site_key text not null default ''
            );
            insert into cookies values
              ('chromium.example', 'session', 'plain', x'', '/', 0, 1, 1, 1, '');
          `);
        });

        const writtenScopes: Array<string | undefined> = [];
        const importer = yield* BrowserImport.BrowserImport.pipe(
          Effect.provide(
            BrowserImport.layer.pipe(
              Layer.provide(
                Layer.succeed(BrowserSession.BrowserSession, {
                  getPartition: () => Effect.die("getPartition must not be reached"),
                  isPartition: () => false,
                  getSession: (scope) =>
                    Effect.succeed({
                      cookies: {
                        set: () => {
                          writtenScopes.push(scope);
                          return Promise.resolve();
                        },
                        flushStore: () => Promise.resolve(),
                      },
                    } as unknown as Session),
                  clearCookies: () => Effect.die("clearCookies must not be reached"),
                  cookiesCleared: () => Effect.die("cookiesCleared must not be reached"),
                  clearCache: () => Effect.die("clearCache must not be reached"),
                }),
              ),
              Layer.provide(DesktopManagedPolicy.layerTest()),
              Layer.provide(
                Layer.succeed(HostProcess.Environment, {
                  HOME: home,
                  T3CODE_FEATURE_FLAGS: FLAG_ON,
                }),
              ),
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/fixture/t3code")),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );

        const listed = (yield* importer.listSources).find((source) => source.id === "chromium");
        assert.isUndefined(listed?.unavailable);
        assert.deepEqual(
          listed?.profiles.map((profile) => profile.directory),
          ["Default"],
        );

        const source = { sourceId: "chromium" as const, sourceProfileDirectory: "Default" };
        yield* importer.syncCookies({ source, scope: "environment-a", persistent: true });
        yield* importer.syncCookies({ source, scope: "environment-a", persistent: true });
        yield* importer.syncCookies({ source, scope: "environment-b", persistent: true });

        assert.deepEqual(writtenScopes, ["environment-a", "environment-b"]);
      }).pipe(
        Effect.provideService(LinuxBrowserSecretPath, undefined),
        Effect.provide(NodeServices.layer),
        Effect.scoped,
      ),
  );
});

describe("BrowserImport.checkBrowserImportPolicy", () => {
  it.effect("allows imports unless a readable policy turns them off, and fails closed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-import-policy-" });
      const outcome = (contents: string | undefined) =>
        Effect.gen(function* () {
          const policyPath = `${dir}/policy.json`;
          yield* fileSystem.remove(policyPath, { force: true });
          if (contents !== undefined) yield* fileSystem.writeFileString(policyPath, contents);
          const readPolicy = readManagedPolicyFile(policyPath).pipe(
            Effect.map((document) => document && { source: policyPath, document }),
          );
          return yield* BrowserImport.checkBrowserImportPolicy(readPolicy).pipe(
            Effect.match({ onFailure: (error) => error.message, onSuccess: () => "allowed" }),
          );
        });
      const policy = (limits?: object) =>
        JSON.stringify({ schemaVersion: 1, organization: "Example Corp", limits });

      assert.equal(yield* outcome(undefined), "allowed");
      assert.equal(yield* outcome(policy()), "allowed");
      assert.equal(yield* outcome(policy({ browserCookieImport: true })), "allowed");
      assert.equal(
        yield* outcome(policy({ browserCookieImport: false })),
        "Example Corp's policy does not allow importing browser cookies.",
      );
      for (const unreadable of ["{ not json", policy({ notALimit: false })]) {
        assert.include(yield* outcome(unreadable), "could not be read");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BrowserImport.writeCookies", () => {
  it.effect("flushes the store after writing, and reports success if the flush fails", () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      const result = yield* BrowserImport.writeCookies(
        {
          cookies: {
            set: () => {
              events.push("set");
              return Promise.resolve();
            },
            flushStore: () => {
              events.push("flush");
              return Promise.reject(new Error("fixture flush failure"));
            },
          },
        },
        { cookies: [cookie, cookie], undecryptable: 0, undecryptableHosts: [] },
      );

      assert.deepEqual(events, ["set", "set", "flush"]);
      assert.deepEqual(result, { imported: 2, skipped: 0, skippedDomains: [] });
    }),
  );
});
