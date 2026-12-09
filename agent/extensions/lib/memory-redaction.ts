/** Shared local-index and remote-embedding boundary. Never log the originals. */
const KEYS = /\bak_[A-Za-z0-9_-]{24,}|(?:sk-(?:ant-|proj-)?|ghp_|gho_|github_pat_|glpat-|xox[abprs]-|AKIA)[A-Za-z0-9_-]{12,}|-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?(?:-----END[^-]*PRIVATE KEY-----|$)|\b[A-Za-z0-9+/_-]{48,}={0,2}/g;
const SECRET_NAME = /(?:^|[_-])(?:api[_-]?key|password|passwd|secret|token|credential|authorization|auth)(?:$|[_-])/i;
export function redactSecrets(text: string, env: Record<string, string | undefined> = process.env, extra: string[] = []): string {
  let safe = text.replace(KEYS, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/\b(?:authorization|proxy-authorization)\s*[:=]\s*[^\r\n]+/gi, 'authorization: [redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, '[redacted]')
    .replace(/(["']?(?:[\w-]*(?:api[_-]?key|password|passwd|secret|token|credentials?|(?:proxy-)?authorization|auth))["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&}\n]+)/gi, '$1[redacted]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@');
  const secrets = [...Object.entries(env).filter(([name, value]) => SECRET_NAME.test(name) && typeof value === 'string' && value.length >= 4).map(([, value]) => value!), ...extra.filter(value => value.length >= 4)];
  for (const secret of new Set(secrets)) safe = safe.replaceAll(secret, '[redacted]');
  return safe;
}
// Shell output is read by the model and stored in the transcript, and it is code, paths and checksums as often as
// config dumps: redactSecrets above would mangle a 48-character path or a sha256. This mask takes only values a
// key name or a published prefix marks as credentials. A prefix starts a word: "task-runner-output" holds "sk-runner-output".
const TOKEN_PREFIXED = new RegExp([
  String.raw`(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}`,
  String.raw`(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|npm_[A-Za-z0-9]{36})`,
  String.raw`(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{16,}`,
  String.raw`(?<![A-Za-z0-9-])xox[abprs]-[A-Za-z0-9-]{10,}`,
  String.raw`(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])`,
  String.raw`(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35}`,
  String.raw`(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`,
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`,
].join('|'), 'g');
// Anchored at the start of a word so a long run of word characters is scanned once, not once per position.
const SECRET_KEY = String.raw`(?:(?:api|auth|secret|access|private)[_-]?key|secret|token|passw(?:or)?d|passphrase|credentials?|authorization)`;
const KEYED_VALUE = new RegExp(
  String.raw`(?<![\w.-])([\w.-]*?${SECRET_KEY}["']?\s*[:=]\s*)(?:"((?:(?:Bearer|Basic|Token) )?[^"\s\\]{6,})"|'((?:(?:Bearer|Basic|Token) )?[^'\s\\]{6,})'|((?:(?:Bearer|Basic|Token) )?[A-Za-z0-9+/=_.~-]{12,})(?![A-Za-z0-9+/=_.~(-]))`,
  'gi');
const BEARER = /\b(Bearer)\s+(?=[A-Za-z0-9+/_=.~-]*\d)[A-Za-z0-9+/_=.~-]{16,}/g;
const URL_PASSWORD = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+@/gi;
// What a config shows where a person fills the value in later, or a variable that holds it, is not the credential.
const NOT_A_CREDENTIAL = /^(?:<[^>]*>|\$\{?\w+\}?|\{\{.*\}\}|%\w+%|\[?redacted\]?|x{4,}|\*{3,}|\.{3,}|your[_-].*|.*placeholder.*|changeme|example.*|string|secret|token|password|true|false|null|none|undefined)$/i;
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
export const CREDENTIAL_MASK = '[redacted]';
/** Mask credentials in tool output: published token prefixes, bearer tokens, URL passwords and the values of
 * key names such as `apiToken`, `CLOUDFLARE_API_TOKEN`, `password`. The source itself is never changed. */
export function maskCredentials(text: string): string {
  return text.replace(TOKEN_PREFIXED, CREDENTIAL_MASK)
    .replace(BEARER, `$1 ${CREDENTIAL_MASK}`)
    .replace(URL_PASSWORD, `$1${CREDENTIAL_MASK}@`)
    .replace(KEYED_VALUE, (whole, key: string, double?: string, single?: string, bare?: string) => {
      const value = double ?? single ?? bare ?? '';
      const secret = value.replace(/^(?:Bearer|Basic|Token) /i, '');
      // A bare value is a credential only when it mixes letters and digits; a quoted one is a literal the file chose.
      if (NOT_A_CREDENTIAL.test(secret) || ENV_NAME.test(secret) || (bare !== undefined && !(/[A-Za-z]/.test(secret) && /\d/.test(secret) && !/^[./~]/.test(secret)))) return whole;
      return double !== undefined ? `${key}"${CREDENTIAL_MASK}"` : single !== undefined ? `${key}'${CREDENTIAL_MASK}'` : `${key}${CREDENTIAL_MASK}`;
    });
}
export function sensitiveMemoryPath(value: string): boolean {
  return /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|(?:auth|credentials?|secrets?)(?:\.[^/\\]+)?|id_(?:rsa|ed25519|ecdsa))$|\.(?:pem|key|p12|pfx)$/i.test(value);
}
