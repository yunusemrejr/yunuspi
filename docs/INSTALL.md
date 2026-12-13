# Install a public release

Use Linux, Windows 10 or 11 (natively, or with WSL2 Ubuntu), or macOS on Intel or Apple Silicon (natively, or with an Ubuntu VM); see [what is tested on each system](PLATFORMS.md). This source distribution owns the YunusPi core and its maintained extensions. Pi 0.85.1 is the historical fork origin; upstream releases never control installation or updates. Quit the desktop and stop all workers before replacing an installation.

## Prerequisites

In Ubuntu:

```sh
sudo apt-get update
sudo apt-get install -y git curl ca-certificates bash tar gzip util-linux ripgrep python3 build-essential bubblewrap findutils
```

Install Node.js 22.19 or later and its matching npm from a trusted Node distribution or version manager. Node.js 24 or later is recommended and is the version used by public CI. Check `node --version` and `npm --version`. Use a user-writable npm installation; avoid running the harness or installer with sudo.

On Windows 10 or 11, in PowerShell:

```powershell
winget install --id Git.Git -e
winget install --id OpenJS.NodeJS.LTS -e
```

Git for Windows brings Git Bash, which the shell tool uses. Open a new PowerShell window afterwards so both are on `PATH`.

## Review and install

```sh
git clone https://github.com/yunusemrejr/yunuspi.git
cd yunuspi
node scripts/install.mjs
node scripts/install.mjs --apply --install-deps
export PATH="$HOME/.pi/agent/bin:$PATH"
yunuspi --version
```

On Windows, in PowerShell:

```powershell
git clone https://github.com/yunusemrejr/yunuspi.git
cd yunuspi
node scripts/install.mjs
node scripts/install.mjs --apply --install-deps
[Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ";$HOME\.pi\agent\bin", 'User')
```

Open a new window, then run `yunuspi --version`. The Windows install has `bin\yunuspi.cmd` and `bin\pi.cmd` in place of the Bash launcher.

## What a fresh install contains

- The desktop app, the owned core and every maintained extension, built and ready.
- 33 skills (design, frontend, engineering, research, media, 3D, office documents and more) and the guides the harness shows to the agent when a task calls for them.
- No accounts and no keys: you add your own provider (see below).

Add `--with-browser` to the install line to download the browser engine that the browser tools and screenshots use. Other programs are optional and stay yours to install. One command shows what is ready, what is missing and the line that installs each on your system:

```sh
yunuspi doctor
```

The version string does not change with every fix. The installation records the exact source commit in `installation.json` (`sourceCommit`); compare it with `git rev-parse HEAD` in the checkout rather than trusting the version string.

Start a first prompt in the terminal, or open the desktop with `yunuspi --gui`. Check the available models with `/model` and the installed programs with `yunuspi doctor` before starting a task.

The first invocation is a read-only preview. The second copies public `agent/` files and the repository-owned `core/` packages into `~/.pi/agent`, installs the exact root workspace lockfile with npm lifecycle scripts disabled, and runs `build:core`. The core is built from local source; no upstream Pi package or version endpoint is consulted. Third-party dependencies still download from npm. The installer explicitly sets up the lockfile-pinned Electron distribution and registers the Linux application launcher entry for the normal installation target. Review their lockfile changes before installing a revision.

The installation contains `runtime/core/`, `runtime/desktop/`, `runtime/node_modules/`, and `bin/yunuspi` (with `bin/pi` as a compatibility alias). Both extension dependency links select that same workspace, so core imports resolve to the owned packages. Add the `bin` directory to your shell's PATH permanently after validating the installation. An unrelated globally installed `pi` is not modified; invoke `yunuspi` to make selection explicit.

Private settings/models are initialized from public templates. Keys, sessions, reminders, local models and private state are never copied from a working installation. An existing target is refused by default. After stopping sessions, `--backup-existing` renames the complete old installation into an adjacent private backup and installs a fresh tree. Active maintained-launcher sessions block replacement. Restore your credentials deliberately from that private backup after reviewing the new configuration; never commit the backup.

`--target /some/empty/path` is supported for staging and CLI checks. The full harness still expects `~/.pi/agent` for several subsystem paths. Omitting `--install-deps` copies source only; the launcher explains that the core needs a build. For an offline installation with a populated npm cache, use `--apply --offline`. This passes `--offline` to npm and skips optional Needle downloads. An incomplete cache fails before replacing the previous installation. Neither mode contacts an upstream Pi release service.

## Validate the owned core

```sh
node ~/.pi/agent/scripts/verify-harness.mjs
```

Read every failure before using YunusPi. Verification checks the owned core, extension inventory, configuration and local safety controls. It does not patch the core or retrieve another Pi version. Maintainers change `core/*/src` and rebuild under YunusPi review and tests. See [updates and recovery](CORE-UPDATES.md).

## Bring your own credentials

Launch `yunuspi`, open Settings and add a key under Provider keys for a provider you control. Alternatively set a provider environment variable such as `OPENAI_API_KEY` or the documented local authentication file outside the Git checkout. Keep credentials out of skills, examples, prompts, shell commands saved to transcripts, screenshots and public issues. Do not copy a private `auth.json`, `models.json`, `.env`, provider receipt cache or entire `.pi` directory into this repository.

Select a model actually available to your account before starting work. Catalog metadata and displayed pricing are estimates, not billing guarantees. Free routes may have limits or disappear. Start with a small task and inspect tool results and costs before enabling autonomous workflows.

## Harness maintenance authority

Start ordinary tasks in their project directory. Those sessions cannot use guarded write/edit or executable tools to modify the active harness. Maintenance requires a new human-started Pi session whose process starts inside the active harness root (`~/.pi` in the standard installation) or one of its descendants. Starting Pi from the home directory, `/`, or another parent/sibling directory does not grant maintenance authority. Child agents and later directory changes do not grant it either. Keep ordinary projects outside `~/.pi` so project sessions remain outside the maintenance boundary.

The eight utility inspection tools start automatically in one local
`yunuspi-utility-mcp` process per session, including built-in helper sessions.
They require no MCP configuration, API keys or manual startup. The harness owns
startup, reuse, bounded restart and shutdown; normal tool guidance and Bash
routing keep the tools discoverable. SQLite/archive inspection uses Python 3.11+
standard-library modules already provided by Ubuntu 24.04+; no Python package
installation is needed. See the [utility tool contracts and limits](../agent/extensions/lib/utility-mcp/README.md).

Linux executable isolation requires working Bubblewrap user namespaces and Python 3. Unsupported environments refuse guarded commands rather than run them without protection. Scripted workflows that execute arbitrary JavaScript inside the Pi process are unavailable outside maintenance sessions; use declarative subagent chains, parallel tasks, fan-out instead. See [security boundaries](SECURITY.md) before enabling third-party extensions.

Ubuntu 24.04+ may restrict unprivileged user namespaces through AppArmor. A `bwrap: setting up uid map: Permission denied` error can indicate that policy. An administrator can review `config/bwrap.apparmor`, check for an existing Bubblewrap profile, and load an appropriate per-executable policy with `sudo apparmor_parser -r config/bwrap.apparmor`. For persistence, install the reviewed profile under `/etc/apparmor.d/`. The supplied profile permits namespace creation for `/usr/bin/bwrap`; it does not globally disable AppArmor or its namespace restrictions. Do not replace a stricter existing organizational policy without review. See [Ubuntu's namespace restrictions](https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces). The harness installer never makes this administrator-level policy change itself.

## Optional browser tooling

```sh
cd ~/.pi/agent/npm
npx --no-install playwright install chromium
```

On Linux, Playwright may also require system packages; install them using its documented OS dependency procedure. Download browsers only when browser tasks are needed. Other tools mentioned in skills are installed separately. No local model download, API subscription, service or scheduled task is silently enabled by this bootstrap.

To chat with a model served by LM Studio, Ollama, llama.cpp or another OpenAI-compatible server, on this computer or on your network, see [LOCAL-MODELS.md](LOCAL-MODELS.md).

## Optional local micro-models

Model weights are not bundled. A normal `--apply` attempts to install pinned, checksummed Needle3 WASM assets; `--skip-needle` and `--offline` skip this optional download. A failed download warns and leaves local semantics unavailable until repair. Kompress requires a separately configured local server. Inspect availability with `micro_status`:

- Needle3: pinned WASM assets are fetched by
  `node agent/extensions/lib/needle-assets.mjs install [--revision …]`;
  `verify`, `repair`, and `smoke` keep the cache healthy.
- Kompress: point at a local server serving the Qwen3-1.7B-GGUF weights
  described in `docs/MICRO-INTELLIGENCE.md`, or the stock-Ollama convenience
  name when using Ollama.
- Jev: no install step; it activates inside sandbox-guarded processes
  using pinned dependencies.

The local language model is no longer installed or offered: `--with-local-lm` is gone, `--skip-local-lm` is accepted as a no-op by `scripts/install.mjs`, and `yunuspi update` no longer accepts `--skip-local-lm`. Installing or updating stops and removes `pi-local-lm.service` and the older `pi-smol-preprocessor.service`, and deletes `local-models/qwen3.5-0.8b` and `local-models/smollm2-135m`.

Direct semantic retrieval uses the `needle-query.mjs` helper. See
`docs/MICRO-INTELLIGENCE.md` for the full pipeline, budgets, and
observer controls (`PI_NEEDLE`, `PI_NEEDLE_SHADOW`,
`PI_MICRO_INTELLIGENCE`).

## Upgrade

Stop the desktop and all running sessions before upgrading. The update command applies a source checkout you reviewed yourself; it never downloads or chooses a revision on your behalf.

```sh
yunuspi update
yunuspi update --check
yunuspi update --latest
# Or install a reviewed local checkout
yunuspi update --source /path/to/reviewed/yunuspi
```

A bare `yunuspi update` shows the workflow without changing anything. Use `--check` to compare commits or `--latest` to install the latest commit from the configured GitHub branch. Choose one action per command. Both accept `--json`. `--source` invokes that checkout's installer with `--apply --install-deps --backup-existing --preserve-state`: it builds the owned core, installs the locked dependencies, keeps the previous installation in an adjacent private backup and carries private settings, credentials, sessions and memory into the new tree. A dependency or build failure leaves the current installation intact. The GNU-style options `--extensions`, `--models` and `--extension <source>` update installed packages or model catalogs without replacing the core; `yunuspi update --help` lists them. If an update is refused, the message names the active desktop or terminal sessions that block it. See [core updates and recovery](CORE-UPDATES.md).

## Uninstall

The public installer has no uninstall flag. To remove YunusPi, stop every session and the desktop, then move `~/.pi/agent` aside and remove the `yunuspi` and `pi` commands from your PATH (on Linux, the launcher is `~/.pi/agent/bin/yunuspi`). The desktop's user-data folder stays where it is until you choose to remove it; **Settings → Workspace data → Open folder** opens it. Keep the directory for a while: it holds your credentials, settings, sessions, memory, local models and any private files you added, and the installer never copies that state into the public checkout. On Windows remove the installed `yunuspi.cmd` and `pi.cmd` shims and the directory junctions after stopping the app.

Replacing an install with `node scripts/install.mjs --apply --install-deps --backup-existing` renames the old `~/.pi/agent` to an adjacent `agent.backup-<timestamp>-<pid>` directory. `--preserve-state` carries compatible private state into the new install instead of leaving all of it in the backup. After a successful activation the installer keeps only the newest automatic backups in `~/.pi` (the number is set by `YUNUSPI_BACKUP_RETAIN`, default 2, range 1-20); manually named backups are never removed. Keep private backups outside the public checkout and never commit them.

## Updates and recovery

Review the new source revision and security changes first. Stop Pi, keep a private backup, then use the explicit backup installation workflow above. Reconfigure your own credentials locally; never merge an old private tree into a source checkout. If installation fails before activation, the previous target remains; if activation fails after its rename, the installer attempts to restore it and reports failure. To roll back an activated install, stop Pi, move the new directory aside and rename the preserved backup to `~/.pi/agent`. The owned core is inside the agent directory and rolls back with it. Upstream Pi releases have no effect. An explicit reviewed-source update preserving private state and compatible local customizations is available as `yunuspi update --source /path/to/reviewed/yunuspi`; normal Pi commands such as `pi update --models` and `pi update --extensions` continue to the owned core. See [the update policy](CORE-UPDATES.md).

If an update is refused, the message lists the blocking desktop and terminal processes, including their working directories when available. Open sessions are saved and the desktop reopens them after the update.

## Desktop launch

Open YunusPi from the Linux application launcher, or run `yunuspi --gui`. Normal interactive launches use the desktop. Headless automation uses `--print` or `--mode rpc`. The app reuses the installed harness and existing credentials; its project/session index and desktop transcripts live separately in the user-data folder. See [the desktop guide](DESKTOP.md). Offline desktop setup requires the matching Electron distribution in the source checkout, prepared once with `npm run setup:desktop`.
