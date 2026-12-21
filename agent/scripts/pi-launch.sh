#!/usr/bin/env bash
# Installed YunusPi launcher: explicit reviewed-source updates and session lease.
set -euo pipefail
NODE="$1"
ENTRY="$2"
shift 2
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT="${PI_CODING_AGENT_DIR:-$(dirname "$SCRIPTS")}"
export PI_CODING_AGENT_DIR="$AGENT"
# Explicit launch flags override the inherited mode; no policy is broadened.
case "${1:-}" in
  --unattended) export YUNUSPI_APPROVAL_MODE=unattended; shift ;;
  --interactive-approvals) export YUNUSPI_APPROVAL_MODE=interactive; shift ;;
esac
if [[ "${1:-}" == update ]]; then
  # Dispatch before taking the session lease. The installer needs it exclusively.
  for arg in "$@"; do
    case "$arg" in
      --source|--check|--latest)
        shift
        exec "$NODE" "$SCRIPTS/core-update.mjs" "$@"
        ;;
    esac
  done
fi
if [[ "${1:-}" == doctor ]]; then
  shift
  if [[ ! -f "$SCRIPTS/doctor.mjs" ]]; then
    echo 'doctor is not installed' >&2
    exit 1
  fi
  exec "$NODE" "$SCRIPTS/doctor.mjs" "$@"
fi
if [[ "${1:-}" == config ]]; then
  shift
  if [[ ! -f "$SCRIPTS/config.mjs" ]]; then
    echo 'config is not installed' >&2
    exit 1
  fi
  exec "$NODE" "$SCRIPTS/config.mjs" "$@"
fi
# YUNUSPI_CORE picks the core: rust (the yunuspi-core binary) or js; unset uses the default the installer wrote.
# The Rust binary serves print mode and the desktop's RPC worker; anything else (--gui, --version) stays on the
# JavaScript core. Keep this selection in step with chooseCore in lib/rust-core.mjs.
CORE="${YUNUSPI_CORE:-}"
if [[ -z "$CORE" && -r "$AGENT/runtime/default-core" ]]; then read -r CORE < "$AGENT/runtime/default-core" || true; fi
CORE="${CORE:-js}"
RUST_BINARY="$AGENT/runtime/rust/yunuspi-core"
[[ -x "$RUST_BINARY" ]] && export YUNUSPI_RUST_CORE="$RUST_BINARY"
RUST_RUN=false
case "$CORE" in
  js) ;;
  rust)
    RUST_SERVES=false
    [[ "${ENTRY##*/}" == rpc-entry.js ]] && RUST_SERVES=true
    for arg in "$@"; do
      [[ "$arg" == "--" ]] && break
      case "${arg%%=*}" in -p|--print|--mode|--export) RUST_SERVES=true ;; esac
    done
    # Flags yunuspi-core does not have (JS_ONLY in lib/rust-core.mjs): the run stays on the JavaScript core.
    if [[ "${ENTRY##*/}" != rpc-entry.js ]]; then
      for arg in "$@"; do
        [[ "$arg" == "--" ]] && break
        case "${arg%%=*}" in
          --api-key|--continue|-c|--fork|--help|-h|--list-models|--models|--name|-n|--no-builtin-tools|-nbt|--prompt-template|--resume|-r|--skill|--theme|--use-theme|--tui-mode|--verbose|--version|-v) RUST_SERVES=false ;;
        esac
      done
    fi
    if [[ "$RUST_SERVES" == true ]]; then
      if [[ -x "$RUST_BINARY" ]]; then RUST_RUN=true
      else
        echo "YunusPi: the Rust core is not installed ($RUST_BINARY); running the JavaScript core. Install Rust with rustup and run the installer again to build it." >&2
        CORE=js
      fi
    fi ;;
  *) echo "YunusPi: YUNUSPI_CORE=$CORE is not rust or js; running the JavaScript core." >&2; CORE=js ;;
esac
export YUNUSPI_CORE="$CORE"
if [[ "$RUST_RUN" != true && ! -f "$ENTRY" ]]; then
  echo 'YunusPi core is not built. Run npm ci --ignore-scripts and npm run build:core inside agent/runtime, or reinstall with --install-deps.' >&2
  exit 1
fi
# Reuse V8 bytecode across launches: core startup is dominated by module
# compilation (~2.2s cold to ~1.5s warm, measured). Node versions the cache
# entries itself and invalidates on source change. Respect an explicit
# user setting, including an empty one that disables the cache.
if [[ -z "${NODE_COMPILE_CACHE+x}" ]]; then
  export NODE_COMPILE_CACHE="$AGENT/cache/node-compile-cache"
  mkdir -p "$NODE_COMPILE_CACHE" 2>/dev/null || unset NODE_COMPILE_CACHE
fi
mkdir -p "$AGENT/logs"
LOCK="$AGENT/logs/harness-session.lock"
if [[ ! -e "$LOCK" ]]; then (umask 077; touch "$LOCK"); fi
exec 8<"$LOCK"
# An update or harness verification holds this lock exclusively; say so instead of hanging silently.
if ! flock --shared --nonblock 8; then
  echo 'YunusPi is waiting for a harness update or verification to finish...' >&2
  flock --shared 8
fi
if [[ "$RUST_RUN" == true ]]; then
  [[ "${ENTRY##*/}" == rpc-entry.js ]] && set -- --mode rpc "$@"
  exec "$RUST_BINARY" "$@"
fi
exec "$NODE" "$ENTRY" "$@"
