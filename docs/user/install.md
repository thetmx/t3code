# Install T3 Code

T3 Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install T3 Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch T3 Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `t3` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://t3.codes/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://t3.codes/install.ps1 | iex
```

Set `T3CODE_CHANNEL=nightly` for nightly builds or `T3CODE_VERSION=<ver>` to pin a version. To try once without installing, run `npx t3@latest` (requires Node.js; always runs the latest stable release).

| Task                          | Command                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| Start server and open web app | `t3` (or `t3 ./my-project`)                                             |
| Start server without browser  | `t3 serve`                                                              |
| Set up remote access          | `t3 up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `t3 service install` ([Background service](./background-service.md))    |
| Update                        | `t3 update`                                                             |
| Reclaim database space        | `t3 doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `t3 uninstall`                                                          |

If `t3` reports a server is already running, connect with `t3 pair` or pass a separate `--base-dir`. Run `t3 --help` for all commands.

### Intel Macs

There is no standalone `t3` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](https://github.com/pingdotgg/t3code/blob/main/docs/operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/thetmx/t3code
cd t3code && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download from [GitHub Releases](https://github.com/thetmx/t3code/releases) or install via a package manager:

| Platform                | Command                                                          |
| ----------------------- | ---------------------------------------------------------------- |
| macOS                   | `brew install --cask t3-code`                                    |
| Windows                 | `winget install T3Tools.T3Code` or `scoop install extras/t3code` |
| Debian / Ubuntu         | `sudo apt install ./T3-Code-*.deb`                               |
| Arch Linux              | `yay -S t3code-bin` (or `yay -S t3code-nightly-bin`)             |
| Nix (flakes, Nix 2.30+) | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code`     |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

- **Ubuntu and Debian**: Install the `.deb` package. T3 Code asks for your password when it installs an update.
- **Linux AppImage**: Make the file executable and run it directly (`chmod +x ./T3-Code-*.AppImage && ./T3-Code-*.AppImage`). Extracted copies cannot update themselves. If you already extracted the app, point your shortcut to the original AppImage. On Ubuntu or Debian, you can also install the `.deb` and use its launcher.
- **Arch Linux**: Update AUR packages with your AUR helper (`yay -Syu`).
- **NixOS / Home Manager**: Add `pkgs.t3code` to `environment.systemPackages` or `home.packages` (`t3code-desktop` launches the app; `t3` is included). Update via Nix rather than the in-app updater.

### T3 Code flake with port spaces

This repository's flake offers the native desktop app and a separate headless
CLI/backend package on Linux. Its
NixOS module can also manage the port-space helper, required tools, and sudo
rules. The desktop runs its backend directly on the host, so there is no
`appimage-run` sandbox or separate server to pair with.

Add the input to your system flake:

```nix
inputs.t3code.url = "github:Oudwins/t3code?ref=feat/nixos-port-spaces";
```

Include the module in your NixOS configuration, replacing `alice` with your
existing username:

```nix
imports = [ inputs.t3code.nixosModules.default ];

programs.t3code = {
  enable = true;
  portSpaces.users = [ "alice" ];
};
```

Pass `inputs` through your configuration's `specialArgs` if your module does not
already receive it. Apply with your normal NixOS rebuild, close the AppImage if
it is running, and launch `t3code-desktop` or the installed app menu entry.
The native app uses the standard T3 home, including your existing projects and
threads. Enable Port spaces in the app's settings; `t3 portspace setup` is not
needed. An empty `portSpaces.users` list installs the app without port-space
permissions.

To check readiness, use `/run/current-system/sw/bin/t3 portspace status`. The
explicit path bypasses any existing AppImage CLI launcher on your PATH. Update
T3 Code through your flake input and rebuild; the native package disables the
in-app updater.

The flake supports `x86_64-linux` and `aarch64-linux`. You can also install only
the app with `nix profile add 'github:Oudwins/t3code?ref=feat/nixos-port-spaces'`,
or try the CLI with
`nix run 'github:Oudwins/t3code?ref=feat/nixos-port-spaces#t3code-cli' -- --help`.
Port-space permissions require the NixOS module.

For a server without Electron or a desktop app, use the same module with
`services.t3code` instead:

```nix
imports = [ inputs.t3code.nixosModules.default ];

services.t3code = {
  enable = true;
  user = "alice";
  portSpaces.enable = true;
};
```

This installs only the CLI/backend and runs it as the named user at boot. The
default listener is `127.0.0.1:3773`, with state under
`~/.local/share/t3code-server`. Configure `host`, `port`, and `dataDir` on the
service to change these. Set `host = "0.0.0.0"` and `openFirewall = true` to
allow direct connections from other machines. Each client still needs to pair:

```bash
/run/current-system/sw/bin/t3 --base-dir "$HOME/.local/share/t3code-server" pair
```

Connect your desktop or mobile client using those pairing details. Install and
authenticate provider CLIs for the service user. Inspect logs with
`journalctl -u t3code`. To install only the CLI without a managed service, use
`nix profile add 'github:Oudwins/t3code?ref=feat/nixos-port-spaces#t3code-cli'`
and run `t3 serve`.

### The `t3` command

The desktop app bundles `t3` and sets it up on first launch (manage anytime under **Settings → About → t3 command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `t3 app` (or `t3 app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). T3 Code manages its own server runtime inside WSL automatically.

## Add projects from folders

Set these on the machine that runs the server, and your code folders become projects without adding each one by hand:

| Variable                    | Becomes a project                                      |
| --------------------------- | ------------------------------------------------------ |
| `CODE_PROJECTS_PARENT_DIRS` | Each Git repository directly inside the listed folders |
| `CODE_PROJECTS`             | Each listed folder                                     |

- **Format**: Separate folders with `:` (`;` on Windows). A leading `~` is your home folder, as in `export CODE_PROJECTS_PARENT_DIRS="$HOME/code:~/work"`. Hidden folders are skipped.
- **Updates**: The server checks at startup and every 30 seconds, so a repository you clone later shows up on its own. A project you delete stays gone until the server restarts. At startup the server also removes projects outside these folders that have no threads.
- **Desktop app**: On macOS and Linux it reads these from your login shell, so set them in your shell profile. It starts with the values it read last time, so a change applies from the second launch after it.

## Mobile app

Install from the [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code) (QR codes are also in **Settings → About → Mobile app**). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- Store builds work with both Stable and Nightly servers. Optional Android beta APKs are under [Android beta releases](https://github.com/thetmx/t3code/releases?q=android-beta-).
- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).
- **Shell profile variables**: On macOS and Linux, the desktop app also passes the variables your shell profile exports (such as API keys or a token your MCP server config references) to every provider. A value set on the instance wins. Restart the app after you change your profile.

### Provider check timeouts

If a working CLI times out during T3 Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 t3 serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how T3 Code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating T3 Code](./updating.md): keep apps, servers, and providers up to date.
