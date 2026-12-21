/** Shared OAuth helpers across device-code and authorization-code providers. */

export function requestSignal(signal, timeoutMs = 30_000) {
    return AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]);
}

export async function readJson(response) {
    try {
        const json = await response.json();
        return json && typeof json === "object" ? json : null;
    }
    catch {
        return null;
    }
}

/** The verification URI is opened in the user's browser; only http(s) URLs are trusted. */
export function trustedHttpUrl(value) {
    if (typeof value !== "string" || !value)
        return null;
    try {
        const url = new URL(value);
        if (url.protocol !== "https:" && url.protocol !== "http:")
            return null;
        return url.href;
    }
    catch {
        return null;
    }
}

export function parseAuthorizationInput(input) {
    const value = input.trim();
    if (!value)
        return {};
    try {
        const url = new URL(value);
        return {
            code: url.searchParams.get("code") ?? undefined,
            state: url.searchParams.get("state") ?? undefined,
        };
    }
    catch {
        // not a URL
    }
    if (value.includes("#")) {
        const [code, state] = value.split("#", 2);
        return { code, state };
    }
    if (value.includes("code=")) {
        const params = new URLSearchParams(value);
        return {
            code: params.get("code") ?? undefined,
            state: params.get("state") ?? undefined,
        };
    }
    return { code: value };
}
