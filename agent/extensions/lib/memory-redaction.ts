/** Shared local-index and remote-embedding boundary. Never log the originals. */
const KEYS = /\bak_[A-Za-z0-9_-]{24,}|(?:sk-(?:ant-|proj-)?|ghp_|gho_|github_pat_|glpat-|xox[abprs]-|AKIA)[A-Za-z0-9_-]{12,}|-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?(?:-----END[^-]*PRIVATE KEY-----|$)|\b[A-Za-z0-9+/_-]{48,}={0,2}/g;
const SECRET_NAME = /(?:^|[_-])(?:api[_-]?key|password|passwd|secret|token|credential|authorization|auth)(?:$|[_-])/i;
/** Credential values in `env`, by variable name. Listing process.env is one native call per variable. */
function envSecrets(env: Record<string, string | undefined>): string[] {
  return Object.entries(env).filter(([name, value]) => SECRET_NAME.test(name) && typeof value === 'string' && value.length >= 4).map(([, value]) => value!);
}
function redactWith(text: string, secrets: ReadonlySet<string>): string {
  let safe = text.replace(KEYS, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/\b(?:authorization|proxy-authorization)\s*[:=]\s*[^\r\n]+/gi, 'authorization: [redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, '[redacted]')
    .replace(/(["']?(?:[\w-]*(?:api[_-]?key|password|passwd|secret|token|credentials?|(?:proxy-)?authorization|auth))["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&}\n]+)/gi, '$1[redacted]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@');
  for (const secret of secrets) safe = safe.replaceAll(secret, '[redacted]');
  return safe;
}
export function redactSecrets(text: string, env: Record<string, string | undefined> = process.env, extra: string[] = []): string {
  return redactWith(text, new Set([...envSecrets(env), ...extra.filter(value => value.length >= 4)]));
}
/** redactSecrets for one pass over many texts: the environment is read once, not once per text. */
export function secretRedactor(env: Record<string, string | undefined> = process.env): (text: string) => string {
  const secrets = new Set(envSecrets(env));
  return text => redactWith(text, secrets);
}
// Shell output is read by the model and stored in the transcript, and it is code, paths and checksums as often as
// config dumps: redactSecrets above would mangle a 48-character path or a sha256. This mask takes only values a
// key name or a published prefix marks as credentials, and leaves code alone because the agent edits from this
// text: identifiers, member paths, calls, type names, variable references, placeholders and plain words stay.
// A prefix starts a word: "task-runner-output" holds "sk-runner-output".
const TOKEN_PREFIXED = new RegExp([
  String.raw`(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}`,
  String.raw`(?<![A-Za-z0-9_-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}`,
  String.raw`(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,})`,
  String.raw`(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{16,}`,
  String.raw`(?<![A-Za-z0-9-])xox[abprs]-[A-Za-z0-9-]{10,}`,
  String.raw`(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])`,
  String.raw`(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35}`,
  String.raw`(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`,
  String.raw`(?<![A-Za-z0-9_.-])ya29\.[A-Za-z0-9_-]{20,}`,
  String.raw`(?<![A-Za-z0-9_.-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`,
  String.raw`(?<![A-Za-z0-9_])shp(?:at|ca|pa|ss)_[a-f0-9]{32}`,
  String.raw`(?<![A-Za-z0-9_])do[opr]_v1_[a-f0-9]{40,}`,
  String.raw`(?<![A-Za-z0-9_-])pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}`,
  String.raw`(?<![0-9])[0-9]{8,10}:AA[A-Za-z0-9_-]{32,}`,
  String.raw`(?<![A-Za-z0-9])https://hooks\.slack\.com/services/T[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]{16,}`,
  String.raw`(?<![A-Za-z0-9])https://(?:discord|discordapp)\.com/api/(?:v\d+/)?webhooks/\d+/[A-Za-z0-9_-]{20,}`,
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)`,
].join('|'), 'g');
const BEARER = /\b(Bearer)\s+(?=[A-Za-z0-9+/_=.~-]*\d)[A-Za-z0-9+/_=.~-]{16,}/g;
const URL_PASSWORD = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:)[^\s/@]+@/gi;
const DOCKER_AUTH = /("auth"\s*:\s*")[A-Za-z0-9+/=]{16,}"/g;
const COOKIE_HEADER = /\b((?:Set-)?Cookie:[ \t]*)[\w.%-]+=[^\r\n]*/gi;

// Key names whose value is a credential. They end the name, directly before ":" or "=", so max_tokens, tokenizer and
// password_file never match. The short names PASS and PWD count only in capitals (DB_PASS, MYSQL_PWD).
const SECRET_KEY = String.raw`(?:(?:api|auth|secret|access|private|encryption|master|signing|jwt|stripe|account|app)[_-]?key(?:[_-]?base)?|secret|token|passw(?:or)?d|passphrase|credentials?|authorization|pass|pwd)`;
const KEY_SEP = new RegExp(String.raw`(${SECRET_KEY})(["']?[ \t]*[:=][ \t]*)`, 'gi');
// A flag written with a space (--password value), sshpass -p, and the one-line netrc form: the value is the next word.
const FLAG_SEP = /(?<![\w-])--(?:[a-z0-9]+-)*(?:password|passwd|token|secret|api-key|apikey)[ \t]+(?=[^\s-])/gi;
const LITERAL_SEP = new RegExp(String.raw`\bsshpass[ \t]+-p[ \t]*|\b(?:machine[ \t]+\S+|default)[ \t]+login[ \t]+\S+[ \t]+password[ \t]+`, 'gi');
// A variable name such as DB_PASSWORD or a header such as X-Auth-Key is written for its literal value.
const LITERAL_KEY = /^[A-Z][A-Z0-9_]*$|^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+$/;

// Longest run read at one key: a longer unbroken run is a blob, masked whole in one step, so a line of repeated
// keys is scanned once instead of once per key.
const RUN_LIMIT = 1024;
const QUOTED_LIMIT = 4096;
const BARE_VALUE = /((?:(?:Bearer|Basic|Token) +)?)([^\s"'`;&,)\]}<>]{0,1025})/iy;
const BARE_TAIL = /[^\s"'`;&,)\]}<>]*/y;
const QUOTED_VALUE: Record<string, RegExp> = {
  '"': new RegExp(String.raw`"((?:(?:Bearer|Basic|Token) )?)((?:[^"\s\\]|\\\S){0,${QUOTED_LIMIT}})"`, 'iy'),
  "'": new RegExp(String.raw`'((?:(?:Bearer|Basic|Token) )?)((?:[^'\s\\]|\\\S){0,${QUOTED_LIMIT}})'`, 'iy'),
};

// What a config shows where a person fills the value in later, a variable that holds it, a type or a plain word
// next to the key is not the credential.
const NOT_A_CREDENTIAL = new RegExp(`^(?:<[^>]*>|\\$\\{?\\w+\\}?|\\{\\{.*\\}\\}|%\\w+%|\\[?redacted\\]?|x{4,}|\\*{3,}|\\.{3,}|your[_-].*|.*placeholder.*|changeme|example.*|` + [
  'string', 'number', 'boolean', 'bool', 'int', 'integer', 'float', 'object', 'array', 'any', 'str', 'bytes', 'void',
  'true', 'false', 'null', 'nil', 'none', 'undefined', 'yes', 'no', 'on', 'off',
  'include', 'omit', 'same-origin', 'required', 'optional', 'bearer', 'basic', 'digest', 'refresh', 'access', 'session',
  'cookie', 'header', 'headers', 'query', 'body', 'auto', 'default', 'enabled', 'disabled', 'enable', 'disable', 'always',
  'never', 'manual', 'text', 'json', 'password', 'passwd', 'secret', 'secrets', 'token', 'credential', 'credentials',
  'authorization', 'apikey', 'api[_-]?key', 'oauth2?', 'jwt', 'empty', 'missing', 'invalid', 'valid', 'expired', 'unknown',
  'hidden', 'masked', 'sensitive', 'secure', 'insecure', 'public', 'private', 'internal', 'external', 'input', 'output',
  'strict', 'lax', 'user', 'username', 'name', 'value', 'key', 'id', 'type', 'hash', 'hashed', 'encrypted', 'plain', 'random',
  'generated', 'custom', 'local', 'remote', 'todo', 'tbd', 'fixme', 'n/a',
].join('|') + ')$', 'i');
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const MEMBER_PATH = /^[A-Za-z_$@][\w$]*(?:(?:\??\.|->|::)[A-Za-z_$][\w$]*)+$/;
const CALL_OR_INDEX = /^[A-Za-z_$][\w$.]*[([{]/;
const NOT_A_LITERAL_START = /^(?:[$({[*!]|[./~]|[A-Za-z]:[\\/]|[a-z][a-z0-9+.-]*:\/\/)/i;
export const CREDENTIAL_MASK = '[redacted]';

interface Found { start: number; end: number; value: string; quoted: boolean; blob: boolean }

function readValue(text: string, at: number): Found | undefined {
  const quote = text[at];
  const quoted = QUOTED_VALUE[quote];
  if (quoted) {
    quoted.lastIndex = at;
    const match = quoted.exec(text);
    if (!match) return undefined;
    const start = at + 1 + match[1].length;
    return { start, end: start + match[2].length, value: match[2], quoted: true, blob: false };
  }
  BARE_VALUE.lastIndex = at;
  const match = BARE_VALUE.exec(text);
  if (!match || !match[2]) return undefined;
  const start = at + match[1].length;
  let end = start + match[2].length;
  const blob = match[2].length > RUN_LIMIT;
  if (blob) { BARE_TAIL.lastIndex = end; end += BARE_TAIL.exec(text)![0].length; }
  return { start, end, value: text.slice(start, end), quoted: false, blob };
}

/** Whether a value that follows a credential key is itself the credential: a quoted literal, or a bare one that is not code. */
function isCredential(found: Found, literal: boolean): boolean {
  const { value } = found;
  if (found.blob) return true;
  if (NOT_A_CREDENTIAL.test(value) || ENV_NAME.test(value) || MEMBER_PATH.test(value) || NOT_A_LITERAL_START.test(value) || CALL_OR_INDEX.test(value)) return false;
  if (found.quoted) return value.length >= 4;
  if (literal) return value.length >= 3;
  // In code a bare word is a name; a bare value mixing in digits or symbols is a literal.
  if (/^\d+$/.test(value)) return value.length >= 6;
  if (/^[A-Za-z_][A-Za-z_-]*$/.test(value)) return false;
  if (/^[A-Za-z_][\w-]*$/.test(value)) return value.length >= 8;
  return value.length >= 4;
}

/** Masks the value after each match of `separators`; scanning resumes after a masked value, so every character is read once. */
function maskAfter(text: string, separators: RegExp, kind: 'key' | 'flag' | 'literal'): string {
  separators.lastIndex = 0;
  let out = '', last = 0, match: RegExpExecArray | null;
  while ((match = separators.exec(text))) {
    let literal = kind === 'literal';
    if (kind === 'key') {
      const keyword = match[1];
      if (/^(?:pass|pwd)$/i.test(keyword) && (keyword !== keyword.toUpperCase() || /[A-Za-z]/.test(text[match.index - 1] ?? ''))) continue;
      let from = match.index;
      while (from > 0 && match.index - from < 64 && /[\w.-]/.test(text[from - 1])) from--;
      if (text[from - 1] === '{' && text[from - 2] === '$') continue; // ${PASS:-default} names a variable, it holds no value
      literal = LITERAL_KEY.test(text.slice(from, match.index + keyword.length));
    }
    const found = readValue(text, match.index + match[0].length);
    if (!found || !isCredential(found, literal)) continue;
    out += text.slice(last, found.start) + CREDENTIAL_MASK;
    last = separators.lastIndex = found.end;
  }
  return last ? out + text.slice(last) : text;
}

/** Mask credentials in tool output: published token prefixes, bearer tokens, URL passwords, cookie headers and the
 * values of key names such as `apiToken`, `CLOUDFLARE_API_TOKEN`, `password`. The source itself is never changed. */
export function maskCredentials(text: string): string {
  let masked = text.replace(TOKEN_PREFIXED, CREDENTIAL_MASK)
    .replace(DOCKER_AUTH, `$1${CREDENTIAL_MASK}"`)
    .replace(COOKIE_HEADER, `$1${CREDENTIAL_MASK}`)
    .replace(BEARER, `$1 ${CREDENTIAL_MASK}`)
    .replace(URL_PASSWORD, `$1${CREDENTIAL_MASK}@`);
  masked = maskAfter(masked, LITERAL_SEP, 'literal');
  masked = maskAfter(masked, FLAG_SEP, 'flag');
  return maskAfter(masked, KEY_SEP, 'key');
}
export function sensitiveMemoryPath(value: string): boolean {
  return /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|(?:auth|credentials?|secrets?)(?:\.[^/\\]+)?|id_(?:rsa|ed25519|ecdsa))$|\.(?:pem|key|p12|pfx)$/i.test(value);
}
