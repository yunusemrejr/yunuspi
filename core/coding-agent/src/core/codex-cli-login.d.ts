export interface CodexCliCredential {
    type: "oauth";
    access: string;
    refresh: string;
    expires: number;
    accountId: string;
}
/** Where the Codex CLI keeps its login: $CODEX_HOME/auth.json, else ~/.codex/auth.json. */
export declare function codexCliAuthPath(env?: NodeJS.ProcessEnv): string;
/** The Codex CLI's ChatGPT login as a YunusPi OAuth credential, or undefined. */
export declare function readCodexCliCredential(authPath?: string): CodexCliCredential | undefined;
/** True when this process runs against the real agent directory. */
export declare function adoptsCodexCliLogin(env?: NodeJS.ProcessEnv): boolean;
/** Falls back to the Codex CLI login for `openai-codex` when the store holds none; everything else passes through. */
export declare function withCodexCliLogin<T>(store: T, options?: { enabled?: boolean; authPath?: string }): T;
