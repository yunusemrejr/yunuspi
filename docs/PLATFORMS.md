# Platform support

The complete harness targets Linux with Bash and GNU utilities. The portable installer uses Node.js, relative dependency links, and atomic installation. This does not make every extension or background service portable.

Three words are kept apart on this page. **Implemented** means the code path exists. **Built** means the owned core and the dependencies build on that system in CI. **Runtime-tested** means the installed harness was started there and did real work in CI.

| System | Implemented | Built | Runtime-tested in CI |
| --- | --- | --- | --- |
| Linux x86_64 (Ubuntu 24.04 or later) | Yes, the full harness | Yes | Yes: the whole test suite, the installer smoke run and the desktop end-to-end run |
| Windows 10 or 11, x64 | Yes, without a command sandbox | Yes | Platform tests, install, launch, a keyless agent run that uses the shell and read tools, and a desktop window that boots |
| Windows 11 on Arm (arm64) | Yes, the same code as x64 | Yes | Platform tests, install, launch, the keyless agent run, and a check that the installed Electron is the arm64 build. The desktop window is not booted there |
| macOS on Intel (x86_64) | Yes, with a Seatbelt write guard | Yes | Platform tests including the write guard on a real Mac, install, launch, the keyless agent run, the native Electron check and a desktop window that boots |
| macOS on Apple Silicon (arm64) | Yes, the same code as Intel | Yes | The same checks as Intel, on an Apple Silicon runner |
| Linux arm64 (Ubuntu 24.04) | Yes, installer and native core | Yes | Installation, launch and a keyless agent run using shell and read tools. Desktop boot is tested on Linux x64 |

No platform has been tested with a paid model in CI: the agent run uses a local keyless fixture model. Windows and macOS are checked on GitHub's hosted runners only (`windows-latest`, `windows-11-arm`, `macos-15-intel`, `macos-15`), not on older releases of either system. Nothing is signed or notarized, and there is no installer package or `.app` bundle: every platform installs from a source checkout with Node.js, and the desktop runs the Electron build that npm downloads for the machine's architecture.

WSL2 on Windows and an Ubuntu virtual machine on a Mac remain the way to get the complete Linux harness, sandbox included, on those machines.

## Preparing a release

The Linux, macOS and Windows workflows run in parallel. Each installer job creates a scratch installation, checks the version and harness, then runs a keyless shell and file read. The job summary shows the time spent in each phase and whether Rust was compiled or restored.

Push and pull request jobs can reuse the native executable for the same OS, architecture, compiler, Rust tree, embedded assets and build scripts. A miss builds the release executable with Cargo. Scheduled runs and manual dispatches always build from source, even on a cache hit. To rehearse a clean release, dispatch the three installer workflows on the same revision. Publishing a tag is separate.

## Native Windows

Install Git for Windows and Node.js, then follow the PowerShell lines in [INSTALL.md](INSTALL.md). The installer writes `yunuspi.cmd` and `pi.cmd`, uses directory junctions where Linux uses links, and starts sessions through a Node launcher.

What differs from Linux:

- **No sandbox.** Linux wraps every command the agent runs in bubblewrap so it cannot touch the harness's own files. Windows has no equivalent, so commands run directly. A command that names the harness folder (`%USERPROFILE%\.pi\agent`) is refused, and the write and edit tools keep the same folder off limits. This check reads the command text; it cannot see a path a script builds while it runs. Use WSL2 when you want the isolated runtime.
- **Linux-only tools.** `sandbox_run`, desktop control (`computer_use`), `workspace_search` and `sqlite_probe` need Linux. They say so when called.
- **The shell tool** uses Git Bash.
- **Not measured.** Heavy jobs run without a memory budget, and the cost of a subagent run that crashed is not recovered into the session total.

`yunuspi doctor` reports the isolation state and the optional programs with their `winget` lines.

## Windows with WSL2

In an administrator PowerShell window, run `wsl --install -d Ubuntu`, reboot if requested, then open Ubuntu and create your Linux user. Run every command in INSTALL.md inside Ubuntu. Clone into `~/src/yunuspi` inside the Linux filesystem; avoid `/mnt/c` for the working harness, dependency installation and session files. Install Node inside WSL rather than reusing a Windows executable. Windows credentials and Linux credentials are separate; configure keys inside Ubuntu.

Interactive usage does not require systemd. The optional `sandbox_run` capability requires a running systemd user manager and delegated cgroup v2 memory, PIDs and CPU controllers; WSL2 must have systemd enabled for it. Optional Linux user services require a WSL installation with systemd enabled. The public installer does not install services, enable boot tasks or change system settings. Closing or shutting down WSL stops its processes.

## Native macOS

Install Node.js 24 or later (for example with Homebrew) and follow the Linux lines in [INSTALL.md](INSTALL.md). The installer writes `yunuspi` and `pi` launchers that start sessions through Node, and the desktop uses Electron's native build for Intel or Apple Silicon.

What differs from Linux:

- **A write guard, not a sandbox.** Commands run under the system's Seatbelt (`sandbox-exec`) with a profile that denies writing, linking and removing inside the harness folder and the other protected folders. Reading, the network and every other folder stay open, as on Linux. Linux adds a private process namespace and ends a command when its parent dies; macOS does not. If `sandbox-exec` is missing, guarded commands are refused.
- **Linux-only tools.** `sandbox_run` and desktop control (`computer_use`) need Linux and say so when called. The pinned portable Blender is a Linux build: install Blender yourself and set `YUNUSPI_BLENDER`.
- **No app bundle.** The desktop starts from the command line with `yunuspi --gui`. It has no Dock icon of its own, no signature and no notarization, so Gatekeeper may ask about Electron on first start.
- **No background services.** The cleanup timer and the other systemd units are Linux-only.

`yunuspi doctor` reports the isolation state and the optional programs with their `brew` lines.

## macOS with a Linux VM

Create an Ubuntu 24.04+ VM using a hypervisor compatible with your Mac (for example UTM). Use Ubuntu ARM64 on Apple Silicon and AMD64 on Intel. Give it at least 4 CPU cores, 8 GiB RAM and 20 GiB disk for the harness, browser dependencies and projects; heavy model or media workflows require more. Complete the Ubuntu installer, open its terminal, and follow INSTALL.md there. Keep `~/.pi` on the VM's native disk. Share or clone project files as appropriate; do not share credential directories into a public repository.

The VM route runs the same Linux commands and process model. It has not been exercised on every hypervisor or CPU architecture. Native npm binaries must exist for your architecture; installation errors are reported rather than ignored.

## Optional capabilities

Playwright needs a separate browser download and OS libraries. FFmpeg, LibreOffice, Blender, CAD tools, compilers, LSP servers and Python packages are optional; skills describe how to use them but do not install applications. The local mini-model weights and credentials are not distributed or enabled by default. Background update services and Linux desktop notifications are also optional. A missing optional capability must be reported as unavailable, not represented as a successful tool run.

## Electron desktop

The new graphical workspace is verified on Linux. WSL2 requires WSLg or another working graphical display for Electron; headless print/RPC mode remains available without one. On native Windows the desktop starts from `yunuspi`. CI opens its window on the Windows runner and checks that the first screen comes up without errors; the full desktop test runs on Linux. A packaged installer is not provided. On Intel and Apple Silicon Macs, CI verifies that the desktop window opens. The full Linux harness remains the supported target.
