/**
 * The ChatGPT subscription login the Codex CLI already holds, offered to YunusPi as the `openai-codex` login.
 *
 * Without it a signed-in Codex CLI leaves YunusPi's own auth.json empty and every model list (the desktop
 * picker, Settings, /model, the team catalog) shows no ChatGPT models. The Codex file stays the single owner of
 * the rotating refresh token: it is read here, and when the token is renewed the new tokens are written back to
 * it (under the lock the Codex CLI side tools use, through a symlink, atomically), never copied into
 * YunusPi's auth.json, where the second copy would go stale and sign the Codex CLI out.
 * A login made in YunusPi itself (a stored `openai-codex` credential) always wins.
 */
import { closeSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../config.js";

const PROVIDER = "openai-codex";
const LOCK_STALE_MS = 2 * 60_000;
const LOCK_WAIT_MS = 2_000;

/** Where the Codex CLI keeps its login: $CODEX_HOME/auth.json, else ~/.codex/auth.json. */
export function codexCliAuthPath(env = process.env) {
    return join(env.CODEX_HOME?.trim() || join(homedir(), ".codex"), "auth.json");
}

function jwtClaims(token) {
    try { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")); } catch { return {}; }
}

/** The Codex CLI's ChatGPT login as a YunusPi OAuth credential, or undefined (no file, API-key mode, unreadable). */
export function readCodexCliCredential(authPath = codexCliAuthPath()) {
    try {
        const raw = JSON.parse(readFileSync(authPath, "utf8"));
        if (raw?.auth_mode != null && raw.auth_mode !== "chatgpt") return undefined;
        const tokens = raw?.tokens;
        const access = typeof tokens?.access_token === "string" ? tokens.access_token.trim() : "";
        const refresh = typeof tokens?.refresh_token === "string" ? tokens.refresh_token.trim() : "";
        if (!access || !refresh) return undefined;
        const claims = jwtClaims(access);
        const accountId = (typeof tokens.account_id === "string" && tokens.account_id.trim()) || claims["https://api.openai.com/auth"]?.chatgpt_account_id;
        if (typeof accountId !== "string" || !accountId || !Number.isFinite(claims.exp)) return undefined;
        return { type: "oauth", access, refresh, expires: claims.exp * 1000, accountId };
    } catch { return undefined; }
}

function writeThroughSymlink(file, data) {
    let target = file;
    try { if (lstatSync(file).isSymbolicLink()) target = realpathSync(file); } catch { /* not a symlink or not there yet */ }
    const tmp = join(dirname(target), `.auth.json.tmp.${process.pid}.${Date.now()}`);
    try {
        writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
        renameSync(tmp, target);
    } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
    }
}

async function withFileLock(lockPath, signal, run) {
    const deadline = Date.now() + LOCK_WAIT_MS;
    let fd;
    while (fd === undefined) {
        signal?.throwIfAborted();
        try { fd = openSync(lockPath, "wx", 0o600); } catch (error) {
            if (error?.code !== "EEXIST") throw error;
            try {
                if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) { rmSync(lockPath, { force: true }); continue; }
            } catch { continue; }
            if (Date.now() >= deadline) throw new Error("The Codex CLI login file is locked by another process.");
            await new Promise(resolve => setTimeout(resolve, 80));
        }
    }
    try { return await run(); } finally {
        try { closeSync(fd); } catch { /* already closed */ }
        rmSync(lockPath, { force: true });
    }
}

/** True when this process runs against the real agent directory (tests and isolated installs never adopt the machine's login). */
export function adoptsCodexCliLogin(env = process.env) {
    return env.YUNUSPI_CODEX_CLI_LOGIN !== "0" && resolve(getAgentDir()) === join(homedir(), CONFIG_DIR_NAME, "agent");
}

/**
 * Wraps a credential store (AuthStorage or the like): `openai-codex` falls back to the Codex CLI login when the
 * store holds none. Every other provider, and a stored `openai-codex` credential, pass through untouched.
 */
export function withCodexCliLogin(store, { enabled = adoptsCodexCliLogin(), authPath = codexCliAuthPath() } = {}) {
    if (!enabled) return store;
    const owns = async options => (await store.list(options)).some(entry => entry.providerId === PROVIDER);
    return {
        read: async (providerId, options) => {
            if (providerId !== PROVIDER) return store.read(providerId, options);
            return (await store.read(providerId, options)) ?? readCodexCliCredential(authPath);
        },
        list: async options => {
            const entries = await store.list(options);
            return entries.some(entry => entry.providerId === PROVIDER) || !readCodexCliCredential(authPath)
                ? entries : [...entries, { providerId: PROVIDER, type: "oauth" }];
        },
        modify: async (providerId, change, options) => {
            if (providerId !== PROVIDER || await owns(options)) return store.modify(providerId, change, options);
            if (!readCodexCliCredential(authPath)) return store.modify(providerId, change, options);
            return withFileLock(`${realpathSync(authPath)}.lock`, options?.signal, async () => {
                const current = readCodexCliCredential(authPath);
                if (!current) return store.modify(providerId, change, options);
                const next = await change(current);
                if (next === undefined) return current;
                // A renewed token of the same account goes back to the Codex file; anything else (a new
                // /login) is YunusPi's own login and is stored here.
                if (next.type !== "oauth" || next.accountId !== current.accountId) return store.modify(providerId, () => next, options);
                if (await owns(options)) throw new Error("The YunusPi login changed during refresh.");
                const raw = JSON.parse(readFileSync(authPath, "utf8"));
                if (raw.tokens?.refresh_token !== current.refresh || raw.tokens?.access_token !== current.access ||
                    (raw.auth_mode != null && raw.auth_mode !== "chatgpt"))
                    throw new Error("The Codex login changed during refresh. Retry with the current login.");
                writeThroughSymlink(authPath, { ...raw, tokens: { ...raw.tokens, access_token: next.access, refresh_token: next.refresh, account_id: next.accountId }, last_refresh: new Date().toISOString() });
                return next;
            });
        },
        delete: (providerId, options) => store.delete(providerId, options),
    };
}
