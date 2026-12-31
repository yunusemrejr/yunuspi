import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { inspectPageState } from "./render-page-state.mjs";
import { inspectNoiseState } from './render-noise-state.mjs';
import { createBrowserLease } from "./browser-session-lease.mjs";
import {
  RequestFault,
  EvaluateScriptError,
  browserFailure,
  mayMutate,
  createBrowserEvents,
  diagnosticText,
  inspectBrowserElement,
  verifyBrowserText,
  safeBrowserUrl,
} from "./browser-diagnostics.mjs";
import {
  MARKER_LIMIT,
  capEvaluateResult,
  clearMarkers,
  paintMarkers,
} from "./browser-markers.mjs";
import { collectBrowserTargets, readBrowserPage, browserHumanHelp } from "./browser-page-tools.mjs";
export { safeBrowserUrl } from "./browser-diagnostics.mjs";
const require = createRequire(new URL("../npm/package.json", import.meta.url));
const { chromium } = require("playwright");
export const BROWSER_REQUEST_MAX_BYTES = 192 * 1024;
// A page script may loop over a site's own API (checking twenty domains, paging a table): 15 s cut those off
// mid-mutation, leaving "effects may have occurred". Scripts get up to a minute; every other step keeps 15 s.
export const STEP_MAX_MS = 15_000;
export const EVALUATE_MAX_MS = 60_000;
const maxTimeoutFor = (action) => action === "evaluate" ? EVALUATE_MAX_MS : STEP_MAX_MS;
const fault = (message) => new RequestFault(message);

// Snapshot collects visible controls only. Keep this selector aligned with
// collectBrowserTargets for hidden find results and the lightweight change count.
const BROWSER_INTERACTIVE_SELECTOR = 'a[href],button,input:not([type="hidden"]),select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="combobox"],[role="textbox"],[role="slider"],[contenteditable=""],[contenteditable="true"],[tabindex]:not([tabindex="-1"])';

function findTargetInfo(el, row) {
  const attr = key => el.getAttribute(key)?.slice(0, 400);
  const clean = value => String(value ?? '').slice(0, 400).replace(/\s+/g, ' ').trim();
  const tag = el.localName;
  const type = tag === 'input' ? el.type : '';
  const text = !el.matches('input,textarea,select,[contenteditable]') ? clean(row ? el.innerText : el.textContent) : '';
  const labelled = (attr('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)
    .map(id => clean(el.getRootNode().getElementById?.(id)?.textContent)).filter(Boolean).join(' ');
  const labels = Array.from(el.labels ?? []).slice(0, 10).map(label => clean(label.textContent)).join(' ');
  const alt = attr('alt') || (['a', 'button'].includes(tag) ? el.querySelector('img[alt]')?.getAttribute('alt') : '');
  const name = clean(labelled || attr('aria-label') || row?.name || labels || text || alt ||
    (['button', 'submit', 'reset'].includes(type) ? el.value : '') || attr('placeholder') || attr('title'));
  const native = { a: 'link', button: 'button', summary: 'button', textarea: 'textbox', select: el.multiple || el.size > 1 ? 'listbox' : 'combobox' };
  const inputRole = { button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox' };
  const role = attr('role')?.trim().split(/\s+/)[0] || (Object.hasOwn(native, tag) ? native[tag] : null) || (tag === 'input'
    ? (inputRole[type] || (['text', 'email', 'tel', 'url'].includes(type) ? 'textbox' : null)) : null);
  const field = ['textbox', 'searchbox', 'spinbutton', 'combobox', 'listbox'].includes(role) || type === 'password' ? 'field' : '';
  return { tag, name, role, fields: [name, text, attr('placeholder'), attr('aria-label'), attr('title'), alt, attr('name'), attr('id'), role, tag, type, field] };
}

const collectFindTargets = new Function('root', 'options', `
  const collect = ${collectBrowserTargets};
  const info = ${findTargetInfo};
  const fold = value => String(value ?? '').slice(0, 400).toLocaleLowerCase().normalize('NFD').replace(/\\p{M}/gu, '').replace(/ı/g, 'i');
  const words = value => fold(value).match(/[\\p{L}\\p{N}]+/gu) ?? [];
  const phrase = value => words(value).join(' ');
  const terms = [...new Set(words(options.query))];
  const search = phrase(options.query);
  const roleFilter = fold(options.role).trim();
  const visible = collect(root, { limit: 4000 });
  const matches = [], closest = [];
  const consider = (el, row) => {
    const { tag, name, role, fields } = info(el, row);
    if (roleFilter && fold(role) !== roleFilter) return;
    const searchable = fields.map(phrase);
    const shared = terms.filter(term => searchable.some(field => field.includes(term))).length;
    const named = phrase(name);
    const descriptors = [...words(role), ...words(tag)];
    const core = words(options.query).filter(word => !descriptors.includes(word)).join(' ');
    const rank = named && (named === search || named === core) ? 3 :
      named && (named.startsWith(search) || core && named.startsWith(core)) ? 2 :
      named && (named.includes(search) || core && named.includes(core)) ? 1 : 0;
    const disabled = row?.disabled ?? (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true');
    const item = { el, row, tag, name, role, disabled, shared, rank };
    if (shared === terms.length) matches.push(item);
    if (name) closest.push(item);
  };
  visible.rows.forEach((row, index) => consider(visible.elements[index], row));
  if (!matches.length) {
    const visibleNodes = new Set(visible.elements);
    const scopes = [root];
    let visited = 0;
    for (const scope of scopes) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.currentNode; el && visited < 4000; el = walker.nextNode()) {
        visited++;
        if (el.shadowRoot) scopes.push(el.shadowRoot);
        if (el.matches?.(${JSON.stringify(BROWSER_INTERACTIVE_SELECTOR)}) && !visibleNodes.has(el)) consider(el);
      }
      if (visited >= 4000) break;
    }
  }
  const ranked = matches.sort((a, b) => Number(a.disabled) - Number(b.disabled) || b.rank - a.rank).slice(0, options.limit);
  const short = value => Array.from(value).slice(0, 80).join('');
  const names = ranked.length ? [] : [...new Set(closest.sort((a, b) => b.shared - a.shared || Number(!a.row) - Number(!b.row) || Number(a.disabled) - Number(b.disabled)).map(item => short(item.name)))].slice(0, 3);
  return { elements: ranked.map(item => item.el), names, rows: ranked.map(({ el, row, tag, role, name, disabled }) => ({
    ...(row ?? { tag, name, role: el.getAttribute('role'), disabled, inViewport: false, bounds: { x: 0, y: 0, width: 0, height: 0 } }),
    find: { name: short(name), role, visible: !!row, enabled: !disabled },
  })) };
`);

const validateBrowserTarget = new Function('el', 'expected', `
  const collect = ${collectBrowserTargets};
  if (!el.isConnected) return false;
  const row = expected.hidden ? { ...(${findTargetInfo})(el), role: el.getAttribute('role') } : collect(el, { limit: 1 }).rows[0];
  return !!row && row.tag === expected.tag && row.name === expected.name && row.role === expected.role;
`);
const CHANGE_ACTIONS = new Set(['click', 'fill', 'press', 'select', 'check', 'upload']);

const SCREENSHOT_LIMIT_BYTES = 1_100_000;
/** A screenshot small enough to attach: a larger one is re-encoded as JPEG and says so. */
async function captureScreenshot(target) {
  const options = { timeout: 10000 };
  const png = await target.screenshot({ ...options, type: "png" });
  if (png.length <= SCREENSHOT_LIMIT_BYTES) return { png: png.toString("base64"), mimeType: "image/png" };
  for (const quality of [80, 55, 30, 12]) {
    const jpeg = await target.screenshot({ ...options, type: "jpeg", quality, scale: "css" });
    if (jpeg.length <= SCREENSHOT_LIMIT_BYTES) return {
      png: jpeg.toString("base64"),
      mimeType: "image/jpeg",
      reencoded: `Shown as JPEG at quality ${quality}: the lossless capture was ${(png.length / 1e6).toFixed(1)} MB, over the attachment limit. Fine detail may be lost.`,
    };
  }
  throw fault("Screenshot exceeds attachment limit even as JPEG; use a smaller viewport or capture one element");
}

// Several matches are no error for a wait: visible means one of them shows,
// hidden that none does, attached and detached speak about the whole set.
const waitForState = (locator, state = "visible", timeout) =>
  (state === "visible" || state === "hidden" ? locator.filter({ visible: true }) : locator).first().waitFor({ state, timeout });

const collectChangeState = new Function('controls', `
  const info = ${findTargetInfo};
  const clean = text => String(text ?? '').slice(0, 400).replace(/\\s+/g, ' ').trim().slice(0, 80).toWellFormed();
  const visible = el => el.getClientRects().length && !el.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(el).visibility === 'visible';
  const scopes = [document];
  const dialogs = [], notices = [];
  let interactive = 0, visited = 0;
  for (const scope of scopes) {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.nextNode(); el && visited < 4000; el = walker.nextNode()) {
      visited++;
      if (el.shadowRoot) scopes.push(el.shadowRoot);
      const control = el.matches(${JSON.stringify(BROWSER_INTERACTIVE_SELECTOR)});
      const dialog = el.matches('dialog[open],[role="dialog"],[role="alertdialog"]');
      const notice = el.matches('output,[role="alert"],[role="status"],[aria-live]:not([aria-live="off"])');
      if (!(control || dialog || notice) || !visible(el)) continue;
      if (control) interactive++;
      if (dialog && dialogs.length < 12) dialogs.push(clean(info(el).name) || 'unnamed');
      if (notice && notices.length < 12) {
        const text = clean(el.innerText ?? el.textContent);
        if (text) notices.push(text);
      }
    }
    if (visited >= 4000) break;
  }
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  const focus = focused && !focused.matches('html,body') ? info(focused) : null;
  const state = el => {
    if (!el?.isConnected) return null;
    if (el.matches('label') && el.control) el = el.control;
    if (el.matches('input[type=checkbox],input[type=radio]')) return { checked: el.checked };
    if (el.hasAttribute('aria-checked')) return { checked: el.getAttribute('aria-checked') };
    if (el.matches('input[type=file]')) return { files: Array.from(el.files ?? []).slice(0, 5).map(file => [file.name.slice(0, 256), file.size, file.lastModified]) };
    if (el.matches('input[type=password],input[autocomplete~=one-time-code],input[autocomplete~=cc-number],input[autocomplete~=cc-csc]')) return null;
    const value = el.matches('input:not([type=hidden]),textarea,select') ? el.value : el.isContentEditable ? el.textContent : undefined;
    if (typeof value !== 'string') return null;
    let signature = value.length;
    for (let i = 0; i < Math.min(value.length, 8000); i++) signature = Math.imul(signature ^ value.charCodeAt(i), 16777619);
    return { value: value.slice(0, 80), signature };
  };
  return { documentTime: performance.timeOrigin, title: clean(document.title),
    focus: focus ? clean(focus.name || focus.role || focus.tag) : '', dialogs, notices,
    interactive: visited < 4000 ? interactive : null, states: controls.map(target => {
      if (target === null) return { ...state(focused), focused: true };
      return state(target.nodeType ? target : document.elementFromPoint(target.x, target.y));
    }) };
`);

function browserUrlChange(before, after) {
  if (before === after || before.split('#', 1)[0] === after.split('#', 1)[0]) return;
  const from = new URL(before), to = new URL(after);
  const sameOrigin = from.origin !== 'null' && from.origin === to.origin;
  const format = url => {
    if (!sameOrigin) return safeBrowserUrl(url.href).slice(0, 100);
    for (const key of url.searchParams.keys()) {
      if (/token|secret|password|passwd|credential|session|auth|code|key/i.test(key)) url.searchParams.set(key, '[redacted]');
    }
    return (url.pathname + url.search).slice(0, 100);
  };
  return `url: ${format(from)} → ${format(to)}`;
}

function summarizeChange(before, after, events) {
  const text = value => diagnosticText(value, 80).toWellFormed();
  const parts = [...events];
  const count = (values, value) => values.filter(item => item === value).length;
  const added = (from, to) => to.find(value => count(to, value) > count(from, value));
  const opened = added(before.dialogs, after.dialogs), closed = added(after.dialogs, before.dialogs);
  if (opened) parts.push(`dialog opened: ${text(opened)}`);
  if (closed) parts.push(`dialog closed: ${text(closed)}`);
  const notice = added(before.notices, after.notices);
  if (notice) parts.push(`new alert/status: ${text(notice)}`);
  if (before.title !== after.title) parts.push(`title: ${text(before.title) || '(empty)'} → ${text(after.title) || '(empty)'}`);
  for (let i = 0; i < before.states.length; i++) {
    const old = before.states[i], next = after.states[i];
    if (!old || !next || old.focused && before.focus !== after.focus) continue;
    if (next.checked !== undefined && old.checked !== next.checked) parts.push(`checked: ${next.checked}`);
    if (next.value !== undefined && (old.value !== next.value || old.signature !== next.signature)) parts.push(`value: ${JSON.stringify(text(next.value))}`);
    if (next.files && JSON.stringify(old.files) !== JSON.stringify(next.files)) parts.push(`files selected: ${next.files.length}`);
  }
  if (before.focus !== after.focus) parts.push(`focus: ${text(after.focus) || 'none'}`);
  if (before.interactive != null && after.interactive != null && Math.abs(after.interactive - before.interactive) > before.interactive * 0.2)
    parts.push(`visible controls: ${before.interactive} → ${after.interactive}`);
  return [...new Set(parts)].join('; ').slice(0, 240).toWellFormed() || 'nothing observable';
}

/** Pages in the workspace open at this origin, answered from the files themselves, so a
 * local page needs no server. `.localhost` keeps the secure context a dev server has. */
export const WORKSPACE_ORIGIN = "http://workspace.localhost";

/** Names no page is handed: hidden files and folders, credential stores and key material. */
const WORKSPACE_PRIVATE = /^(?:\..*|auth\.json|models\.json|credentials.*|.*\.(?:pem|key|crt|p12|pfx))$/i;
const WORKSPACE_FILE_MAX_BYTES = 20 * 1024 * 1024;
const workspaceUrl = (url) => typeof url === "string" && url.startsWith(WORKSPACE_ORIGIN + "/");
const withoutHash = (url) => url.replace(/#.*$/s, "");
const outside = (relative) => relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
const privateName = (relative) => relative.split(path.sep).some((part) => WORKSPACE_PRIVATE.test(part));
/** A document this runner answered: a workspace page, or a srcdoc frame that one wrote. */
const ownDocument = (frame) => workspaceUrl(frame.url()) || (frame.url() === "about:srcdoc" && !!frame.parentFrame() && ownDocument(frame.parentFrame()));
const WORKSPACE_REFUSAL = "A move to a workspace page was refused. One opens through this tool's open, navigate or new_tab, or through a same-tab link in a workspace page that sends its referrer; a redirect, a page from the web, a new-tab link and a noreferrer link do not open one. Use navigate with the page's path.";

/** What the runner knows about its workspace pages: which tabs it is sending where, which
 * addresses it has opened, and which files it has answered with since its last reply. */
export function createWorkspaceTrust() {
  const files = new Set();
  let unnamed = false, since;
  return {
    refused: new WeakSet(), opening: new WeakMap(), traversing: new WeakSet(), opened: new Set(), turnedAway: false,
    served(file) {
      since ??= Date.now();
      if (files.has(file)) return;
      if (files.size >= 300) unnamed = true;
      else files.add(file);
    },
    /** Files answered since the last call and when the first of them was; null when there were too many to name. */
    takeServed() {
      const list = unnamed ? null : [...files], from = since;
      files.clear(); unnamed = false; since = undefined;
      return list === null || list.length ? { localFiles: list, localFilesSince: from } : {};
    },
  };
}

/** Who may ask the workspace origin for a file. A document in a trusted workspace tab may, for
 * what it loads. A tab or a frame comes to a workspace page only through a navigation this
 * runner started, or one a workspace document started: that one names the document as its
 * referrer, which no page from the web can do, be it in the tab, in a frame of a workspace page
 * or in a tab one opened. A request that a redirect led here is never answered (this origin
 * sends none, so another server sent it). A site on the web can therefore neither read local
 * files through the origin nor send a tab to a local page of its choosing; the most it can do
 * is return a workspace tab to an address that was opened before. */
export function workspaceRequestAllowed(request, trust) {
  const frame = request.frame(), page = frame.page(), main = page.mainFrame(), url = withoutHash(request.url());
  const direct = !request.redirectedFrom();
  const trusted = direct && workspaceUrl(main.url()) && !trust.refused.has(page);
  if (!request.isNavigationRequest()) return trusted && ownDocument(frame);
  const ownLink = trusted && workspaceUrl(request.headers().referer);
  if (frame !== main) return ownLink;
  // An address opened before is where a page going back or reloading itself asks to be, with no referrer to show.
  const allowed = ownLink || (direct && (trust.opening.get(page) === url || ((trusted || trust.traversing.has(page)) && trust.opened.has(url))));
  if (!allowed) { trust.refused.add(page); trust.turnedAway = true; }
  else {
    trust.refused.delete(page);
    trust.opened.delete(url);
    trust.opened.add(url);
    if (trust.opened.size > 256) trust.opened.delete(trust.opened.values().next().value);
  }
  return allowed;
}

/** Answer a workspace-origin request from the workspace folder. */
async function fulfilWorkspaceFile(route, root, trust) {
  const request = route.request();
  let allowed = false;
  try { allowed = workspaceRequestAllowed(request, trust); } catch { /* a request with no frame belongs to no page */ }
  // A refused navigation is dropped, so the tab does not come to rest on the address it was sent to.
  if (!allowed && request.isNavigationRequest()) return route.abort("blockedbyclient").catch(() => {});
  let asked;
  try {
    if (!allowed) throw Error("foreign page");
    asked = path.resolve(root, decodeURIComponent(new URL(request.url()).pathname).replace(/^\/+/, ""));
    if (outside(path.relative(root, asked))) { asked = undefined; throw Error("outside the workspace"); }
    let file = await fs.realpath(asked), stat = await fs.stat(file);
    if (stat.isDirectory()) {
      asked = path.join(file, "index.html");
      file = await fs.realpath(asked);
      stat = await fs.stat(file);
    }
    const inside = path.relative(root, file);
    if (outside(inside)) throw Error("outside the workspace");
    if (privateName(inside) || privateName(path.relative(root, asked))) throw Error("private file");
    if (!stat.isFile() || stat.size > WORKSPACE_FILE_MAX_BYTES) throw Error("not a servable file");
    trust.served(file);
    return await route.fulfill({ status: 200, path: file });
  } catch (error) {
    // A file the page asked for that is not there decides what the page shows once it exists.
    if (asked && error?.code === "ENOENT" && !privateName(path.relative(root, asked))) trust.served(asked);
    return route.fulfill({ status: 404, contentType: "text/plain; charset=utf-8", body: "No such file in the workspace" }).catch(() => {});
  }
}

/** A lone expression such as `document.title` or `document.readyState ===
 * "complete"` is a common script shape; as a function body it returns
 * undefined, so evaluate reports nothing and a function wait never resolves.
 * Return it when the wrapped form parses; any statement body runs unchanged. */
export function expressionBody(script, Ctor) {
  const text = script.trim().replace(/;\s*$/, "");
  if (/\breturn\b/.test(text) || /^(?:const|let|var|if|for|while|do|switch|function|class|throw|try)\b/.test(text)) return script;
  try { new Ctor(`return (${text}\n);`); return `return (${text}\n);`; } catch { return script; }
}

async function evaluateScript(surface, script, timeout, maxChars) {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  let evaluator;
  try {
    evaluator = new AsyncFunction("element", "args", `
      const cap = ${capEvaluateResult.toString()};
      let value;
      try {
        value = await (async () => {${expressionBody(script, AsyncFunction)}\n})();
      } catch (error) {
        let message = "Script threw without a readable message";
        try { message = String(error?.message ?? error).split(/\\r\\n?|[\\n\\u2028\\u2029]/, 1)[0].trim().slice(0, 8000); } catch {}
        return { scriptError: message };
      }
      return { evaluation: cap(value, args.maxChars) };
    `);
  } catch (error) {
    if (error instanceof SyntaxError) throw new EvaluateScriptError(error.message);
    throw error;
  }
  let deadline;
  try {
    const result = await Promise.race([
      surface.locator(":root").evaluate(evaluator, { maxChars }, { timeout }),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(Error("Evaluation timeout; script may still be running; inspect before retrying")), timeout); }),
    ]);
    if (Object.hasOwn(result, "scriptError")) throw new EvaluateScriptError(result.scriptError);
    return result.evaluation;
  } finally { clearTimeout(deadline); }
}

/** Listen before creating any page: a popup can log before its page event. */
export function createBrowserPageLogs(context) {
  const byPage = new WeakMap();
  const forPage = (page) => {
    let events = byPage.get(page);
    if (!events) {
      events = createBrowserEvents();
      byPage.set(page, events);
    }
    return events;
  };
  context.on("console", (message) => {
    const owner = message.page();
    if (!owner) return;
    const location = message.location();
    forPage(owner).record(`console-${message.type()}`, {
      message: diagnosticText(message.text()),
      location: {
        url: safeBrowserUrl(location.url),
        line: location.lineNumber,
        column: location.columnNumber,
      },
    });
  });
  context.on("weberror", (event) => {
    const owner = event.page();
    if (!owner) return;
    const error = event.error();
    forPage(owner).record("page-script-error", {
      message: diagnosticText(error.stack ?? error.message, 1200),
    });
  });
  return forPage;
}

export function browserUrl(raw) {
  const url = new URL(raw);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw fault(
      "Browser navigation requires HTTP(S) without embedded credentials",
    );
  return url.href;
}

export function browserRequestAllowed(raw, isNavigation = false) {
  if (isNavigation) {
    if (raw === "about:blank") return true;
    browserUrl(raw);
    return true;
  }
  if (/^(?:data:|blob:|about:blank$)/i.test(raw)) return true;
  if (/^wss?:/i.test(raw)) {
    browserUrl(raw.replace(/^ws/i, "http"));
    return true;
  }
  browserUrl(raw);
  return true;
}

const UPLOAD_FILE_MAX_BYTES = 50 * 1024 * 1024;
/** The first root is the session working directory and is the base for relative paths. */
export async function resolveUploadPaths(files, roots) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 5)
    throw fault("upload requires 1–5 local file paths");
  const [workingDirectory] = roots;
  const allowed = [];
  for (const root of roots) {
    const real = root && await fs.realpath(root).catch(() => undefined);
    if (real) allowed.push(real);
  }
  const uploadable = [];
  for (const [index, raw] of files.entries()) {
    if (typeof raw !== "string")
      throw fault(`Upload file ${index + 1} must be a path string`);
    const name = JSON.stringify(raw);
    if (!raw.trim() || raw.length > 1024 || raw.includes("\0"))
      throw fault(`Invalid upload path: use 1–1024 characters without null bytes. Received ${name}`);
    const refused = (why) => fault(`Cannot upload: ${why}. File: ${name}`);
    if (!path.isAbsolute(raw) && !workingDirectory)
      throw refused("relative paths require a session working directory");
    let real;
    try {
      real = await fs.realpath(path.isAbsolute(raw) ? raw : path.resolve(workingDirectory, raw));
    } catch (error) {
      throw refused(["ENOENT", "ENOTDIR"].includes(error.code) ? "no such file" : "the path could not be resolved");
    }
    if (!allowed.some((root) => !outside(path.relative(root, real))))
      throw refused("it is outside the session's working directory and temp folder; use a file in one of those folders");
    const stat = await fs.stat(real).catch(() => undefined);
    if (!stat) throw refused("the file could not be inspected");
    if (!stat.isFile()) throw refused("it is not a regular file");
    if (stat.size > UPLOAD_FILE_MAX_BYTES) throw refused(`it is larger than ${UPLOAD_FILE_MAX_BYTES} bytes`);
    uploadable.push(real);
  }
  return uploadable;
}

export async function runBrowserSession(input, output) {
  let browser,
    context,
    page,
    closing = false,
    attachedOverCdp = false,
    connectionMode = "isolated",
    workspaceRoot,
    uploadRoots = [],
    requestId = 0;
  const agentOwnedPages = new WeakSet();
  // A reply is acknowledged when the next request arrives. Until then a lost
  // transport must not erase the tab needed to reconcile a possible mutation.
  let pendingMutationPage;
  const lease = createBrowserLease();
  const tabs = new Map(), frameIds = new WeakMap();
  let tabSequence = 0, refSequence = 0, frameSequence = 0;
  let logs, network;
  const disposeTargets = async (tab) => {
    const old = [...tab.refs.values(), ...tab.markers.values()];
    tab.refs.clear(); tab.retired.clear(); tab.markers.clear();
    await Promise.all(old.map(({ handle }) => handle.dispose().catch(() => {})));
  };
  const selectCreated = async child => {
    agentOwnedPages.add(child);
    const created = [...tabs.values()].find(tab => tab.page === child);
    if (!created) {
      await child.close({ runBeforeUnload: false }).catch(() => {});
      throw fault("The new tab could not be tracked. Inspect tabs before navigating.");
    }
    selectTab(created);
  };
  const activeTab = () => [...tabs.values()].find(tab => tab.page === page);
  const selectTab = tab => { page = tab.page; logs = tab.logs; network = tab.network; };
  const tabList = () => [...tabs.values()].map(tab => ({ tab: tab.id, active: tab.page === page, url: safeBrowserUrl(tab.page.url()), ...(tab.title ? { title: tab.title } : {}) }));
  const requests = new WeakMap();
  const record = (kind, extra) => logs?.record(kind, extra);
  const workspaceTrust = createWorkspaceTrust();
  // Imported sign-in cookies go into the private browser only: an attached browser
  // has its own, and writing older copies over them could sign the user out.
  const seedCookies = async (cookies) => {
    if (attachedOverCdp || !Array.isArray(cookies) || !cookies.length) return undefined;
    try { await context.addCookies(cookies); } catch { return "the browser refused the imported cookies"; }
  };
  const pageUrl = (raw) => {
    const url = browserUrl(raw);
    if (url.startsWith(WORKSPACE_ORIGIN + "/") && !workspaceRoot)
      throw fault("A workspace page opens only in the harness's own browser; for an attached browser, serve the folder over HTTP");
    return url;
  };
  /** Navigate a tab on the agent's request; a workspace address is answered for exactly this navigation. */
  const goTo = async (target, raw, options) => {
    const url = pageUrl(raw);
    if (workspaceUrl(url)) workspaceTrust.opening.set(target, withoutHash(new URL(url).href));
    try { return await target.goto(url, options); }
    finally { workspaceTrust.opening.delete(target); }
  };
  const pageKey = (target) => createHash("sha256").update(new URL(target.url()).href).digest("hex");
  const close = async (preservePending = false) => {
    if (closing) return;
    closing = true;
    if (attachedOverCdp) {
      for (const tab of tabs.values()) {
        if (agentOwnedPages.has(tab.page) && !(preservePending && tab.page === pendingMutationPage)) {
          await tab.page.close({ runBeforeUnload: false }).catch(() => {});
        }
      }
    }
    await browser?.close().catch(() => {});
  };
  let lifetime;
  const armExpiry = () => {
    clearTimeout(lifetime);
    lifetime = setTimeout(() => {
      close(true).finally(() => process.exit(0));
    }, lease.receipt().remainingMs);
    lifetime.unref();
  };
  armExpiry();
  const terminate = () => close(true).finally(() => process.exit(0));
  process.on("SIGTERM", terminate);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      pendingMutationPage = undefined;
      if (Buffer.byteLength(line, "utf8") > BROWSER_REQUEST_MAX_BYTES) {
        // Frames emitted by browser-session.ts always lead with this bounded id.
        // Keep the failure correlated and structured instead of crashing the
        // runner if versions ever disagree about their transport cap.
        const match = /^\{"id":"([a-f0-9-]{1,64})"/.exec(line);
        if (!match) throw Error("Uncorrelated browser request exceeds limit");
        output.write(JSON.stringify({
          id: match[1],
          result: {
            ok: false,
            failure: {
              stage: "transport",
              kind: "request-limit",
              outcome: "not-dispatched",
              nextStep: `Reduce the browser request below ${BROWSER_REQUEST_MAX_BYTES} UTF-8 bytes; no browser action was dispatched.`,
            },
          },
        }) + "\n");
        continue;
      }
      let id,
        action,
        waitKind,
        cookieProblem,
        batch,
        uploadDispatched = false,
        stage = "validation";
      const probeHandles = [];
      try {
        const request = JSON.parse(line);
        id = request.id;
        ({ action, kind: waitKind } = request);
        const p = request;
        if (p.files !== undefined && action !== "upload") throw fault("files is only valid for upload");
        if (action === "find") {
          if (typeof p.query !== "string" || !/[\p{L}\p{N}]/u.test(p.query) || [...p.query].length > 200)
            throw fault("find requires query with words, 1–200 characters");
          if (p.limit !== undefined && (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > 10))
            throw fault("find limit must be an integer from 1 to 10");
          if (p.role !== undefined && (typeof p.role !== "string" || !p.role.trim() || p.role.length > 50))
            throw fault("find role must be a nonempty ARIA role");
        }
        // Find is a snapshot-class read; caller-supplied predicates count like evaluate.
        lease.consume(action === 'find' ? 'snapshot' : action === 'verify' && p.kind === 'function' ? 'evaluate' : action);
        armExpiry();
        const timeout = p.timeoutMs ?? (action === "evaluate" ? 15_000 : 5000);
        if (!Number.isInteger(timeout) || timeout < 100 || timeout > maxTimeoutFor(action))
          throw fault(`Invalid timeoutMs: use 100–${maxTimeoutFor(action)}`);
        if (action === "close") {
          await close();
          output.write(
            JSON.stringify({ id, result: { ok: true, closed: true } }) + "\n",
          );
          break;
        }
        if (!browser) {
          if (action !== "open") throw fault("Open the browser session first");
          if (p.url !== undefined) browserUrl(p.url);
          const requestedMode = p.connectionMode ?? (p.cdpUrl ? "cdp" : "isolated");
          if (p.visible && requestedMode === "isolated" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
            throw fault("Visible browser requires a desktop display; omit visible for screenshots and text-based human help");
          stage = "launch";
          const cdpCandidates = p.cdpUrl
            ? [p.cdpUrl]
            : (requestedMode === "cdp" || requestedMode === "user") && Array.isArray(p.cdpCandidates)
              ? p.cdpCandidates
              : [];
          for (const candidate of cdpCandidates) {
            try {
              browser = await chromium.connectOverCDP(candidate, { timeout: 3000, noDefaults: true });
              attachedOverCdp = true;
              connectionMode = "cdp";
              break;
            } catch {}
          }
          if (!browser && (requestedMode === "cdp" || p.cdpUrl)) {
            throw fault("Could not connect to browser CDP endpoint; launch the browser with --remote-debugging-port=9222 or use connectionMode:user");
          }
          if (!browser) {
            browser = await chromium.launch({
              channel: process.env.PI_RENDER_BROWSER_CHANNEL ?? "chrome",
              headless: p.visible !== true,
              chromiumSandbox: true,
              timeout: 15_000,
              // Only this runner answers for the workspace origin. A redirect to it is not routed
              // and would reach whatever listens on this machine's port 80, so the name resolves nowhere.
              args: [`--host-resolver-rules=MAP ${new URL(WORKSPACE_ORIGIN).hostname} ~NOTFOUND`],
            });
            connectionMode = Array.isArray(p.initialCookies) && p.initialCookies.length > 0 ? "user-cookies" : "isolated";
          }
          context = attachedOverCdp && browser.contexts().length > 0
            ? browser.contexts()[0]
            : await browser.newContext({
                viewport: { width: 1280, height: 800 },
                acceptDownloads: false,
                serviceWorkers: "block",
                permissions: [],
              });
          cookieProblem = await seedCookies(p.initialCookies);
          if (cookieProblem) connectionMode = "isolated";
          const sessionRoot = typeof p.localRoot === "string" && path.isAbsolute(p.localRoot)
            ? await fs.realpath(p.localRoot).catch(() => undefined) : undefined;
          const tempRoot = typeof p.tempRoot === "string" && path.isAbsolute(p.tempRoot) ? p.tempRoot : undefined;
          uploadRoots = [sessionRoot, tempRoot];
          const pageLogs = createBrowserPageLogs(context);
          if (!attachedOverCdp) {
            workspaceRoot = sessionRoot;
            await context.route("**/*", (route) => {
              if (workspaceRoot && workspaceUrl(route.request().url())) return fulfilWorkspaceFile(route, workspaceRoot, workspaceTrust);
              try {
                browserRequestAllowed(route.request().url(), route.request().isNavigationRequest());
                return route.continue();
              } catch {
                record("unsupported-protocol-blocked");
                return route.abort();
              }
            });
          }
          const attachPage = (child) => {
            if ([...tabs.values()].some(t => t.page === child)) return;
            if (tabs.size >= 8) {
              record("tab-limit", { limit: 8 });
              if (!attachedOverCdp || agentOwnedPages.has(child)) child.close().catch(() => {});
              return;
            }
            const tab = { id: `tab-${++tabSequence}`, page: child, logs: pageLogs(child), network: createBrowserEvents(), refs: new Map(), retired: new Map(), markers: new Map(), dialog: null };
            tabs.set(tab.id, tab);
            const { logs, network } = tab;
            const record = (kind, extra) => logs.record(kind, extra);
            child.on("framenavigated", frame => {
              if (frame === child.mainFrame()) void disposeTargets(tab);
            });
            child.on("domcontentloaded", () => { child.title().then(title => tab.title = diagnosticText(title, 120)).catch(() => {}); });
            child.on("close", () => {
              tabs.delete(tab.id);
              void disposeTargets(tab);
              if (page === child) {
                const next = tabs.values().next().value;
                if (next) selectTab(next);
                else page = undefined;
              }
            });
            child.setDefaultTimeout(5000);
            child.setDefaultNavigationTimeout(15_000);
            child.on("dialog", (dialog) => {
              const decision = tab.dialog;
              tab.dialog = null; // One dialog response, never a persistent auto-accept policy.
              const accept = decision?.mode === "accept";
              record(accept ? "dialog-accepted" : "dialog-dismissed", { type: dialog.type(), message: diagnosticText(dialog.message()) });
              (accept ? dialog.accept(decision.text) : dialog.dismiss()).catch(() => {});
            });
            child.on("download", (download) => {
              record("download-cancelled");
              download.cancel().catch(() => {});
            });
            child.on("request", (request) => {
              const entry = {
                requestId: ++requestId,
                url: safeBrowserUrl(request.url()),
                method: request.method(),
                resourceType: request.resourceType(),
              };
              requests.set(request, entry);
              network.record("request", entry);
            });
            child.on("response", (response) => {
              const entry = requests.get(response.request());
              network.record("response", {
                ...entry,
                status: response.status(),
                contentType: diagnosticText(
                  response.headers()["content-type"] ?? "",
                  100,
                ),
              });
              if (response.status() >= 400)
                record("http-error", {
                  status: response.status(),
                  url: safeBrowserUrl(response.url()),
                });
            });
            child.on("requestfinished", (request) => {
              const timing = request.timing();
              network.record("finished", {
                ...requests.get(request),
                durationMs: Math.max(0, Math.round(timing.responseEnd)),
                responseStartMs: Math.max(0, Math.round(timing.responseStart)),
              });
            });
            child.on("requestfailed", (request) => {
              const failure = {
                ...requests.get(request),
                failure: diagnosticText(request.failure()?.errorText, 120),
              };
              network.record("failed", failure);
              record("request-failed", failure);
            });
          };
          context.on("page", attachPage);
          if (attachedOverCdp && typeof context.pages === "function") {
            for (const existingPage of context.pages()) {
              attachPage(existingPage);
              existingPage.title().then(title => {
                const tab = [...tabs.values()].find(t => t.page === existingPage);
                if (tab) tab.title = diagnosticText(title, 120);
              }).catch(() => {});
            }
          }
          if (tabs.size === 0 || p.url !== undefined) {
            if (tabs.size >= 8) throw fault("Browser tab limit is 8. No page was opened or navigated.");
            const created = await context.newPage();
            attachPage(created);
            await selectCreated(created);
          } else {
            // CDP target order is independent of the foreground tab. Probe focus
            // without bringing any page to the front or reading its contents.
            const attached = [...tabs.values()];
            const focused = await Promise.all(attached.map(tab =>
              tab.page.locator("html").evaluate(el => el.ownerDocument.hasFocus(), undefined, { timeout }).catch(() => false)));
            const active = attached.find((tab, i) => focused[i] && tabs.has(tab.id));
            const selected = active ?? tabs.values().next().value;
            if (!selected) throw fault("All attached tabs closed. Reconnect and inspect tabs.");
            selectTab(selected);
          }
        }
        if (context && p.seedCookies) cookieProblem = await seedCookies(p.seedCookies);
        if (p.tab) {
          const selected = tabs.get(p.tab);
          if (!selected) throw fault("Unknown tab; use tabs to inspect live tab ids");
          selectTab(selected);
        }
        if (action === "new_tab") {
          if (tabs.size >= 8) throw fault("Browser tab limit is 8; close a tab first");
          browserUrl(p.url); // Validate before allocating a page.
          await selectCreated(await context.newPage());
        }
        if (!page && action !== "tabs") throw fault("No open tab; use new_tab with an HTTP(S) URL");
        let surface = page;
        if (p.frame) {
          surface = page.frames().find(frame => frameIds.get(frame) === p.frame);
          if (!surface) {
            const element = await page.locator(p.frame).elementHandle({ timeout });
            try { surface = await element?.contentFrame(); } finally { await element?.dispose(); }
          }
          if (!surface) throw fault("Unknown frame; inspect frames before selecting one");
        }
        const hasLocatorTarget = (q = p) =>
          typeof q.ref === "string" || Number.isInteger(q.marker) ||
          (typeof q.selector === "string" && q.selector.length > 0) ||
          typeof q.role === "string";
        // Every observation hands out fresh refs, so a model that fills two fields in a row holds one stale ref after the
        // first fill. A retired ref is honoured only when the page URL is unchanged and exactly one live element has the
        // same tag, role and non-empty name: the criterion that already decides whether a ref is still valid.
        let remapped;
        const remapRetired = (tab, ref) => {
          const old = tab.retired.get(ref);
          if (!old || !old.identity.name || old.url !== tab.page.url()) return undefined;
          const same = [...tab.refs.entries()].filter(([, row]) => row.identity.tag === old.identity.tag && row.identity.name === old.identity.name && row.identity.role === old.identity.role);
          if (same.length !== 1) return undefined;
          remapped = { ...remapped, [ref]: same[0][0] };
          return same[0][1];
        };
        const locate = async (q = p) => {
          if (q.ref || Number.isInteger(q.marker)) {
            const tab = activeTab();
            const target = q.ref ? tab.refs.get(q.ref) ?? remapRetired(tab, q.ref) : tab.markers.get(q.marker);
            if (!target || !await target.handle.evaluate(validateBrowserTarget, target.identity).catch(() => false))
              throw fault("Stale browser reference; capture snapshot or markers again");
            if (q.frame ?? p.frame) throw fault("References already identify their frame; omit frame");
            return target.handle;
          }
          if (
            typeof q.selector === "string" &&
            q.selector.length > 0 &&
            q.selector.length <= 256
          )
            return surface.locator(q.selector);
          if (
            typeof q.role === "string" &&
            typeof q.name === "string" &&
            q.name.length <= 256
          )
            return surface.getByRole(q.role, { name: q.name, exact: true });
          throw fault(
            "Use a marker id, selector or exact role/name observed in this browser session",
          );
        };
        const upload = async (q, actionTimeout) => {
          if (!Number.isInteger(actionTimeout) || actionTimeout < 100 || actionTimeout > 15000)
            throw fault("Invalid timeoutMs: use 100–15000");
          const target = await locate(q);
          const isFileInput = await target.evaluate(element => {
            const input = element.tagName === "LABEL" ? element.control : element;
            return input?.tagName === "INPUT" && input.type === "file";
          }, undefined, { timeout: actionTimeout });
          if (!isFileInput)
            throw fault("Upload needs the file input itself or its label. Inspect the page to find it.");
          const paths = await resolveUploadPaths(q.files, uploadRoots);
          uploadDispatched = true;
          await target.setInputFiles(paths, { timeout: actionTimeout });
          record("upload");
        };
        const readCoords = (q = p) => {
          if (q.frame ?? p.frame) throw fault("Coordinates address the main viewport; omit frame");
          if (!Number.isInteger(q.x) || !Number.isInteger(q.y) || q.x < 0 || q.y < 0)
            throw fault("Coordinate actions need integer x/y of at least 0 (CSS pixels)");
          return { x: q.x, y: q.y };
        };
        const snapshot = async () =>
          (hasLocatorTarget() ? await locate() : surface.locator(":root")).evaluate(
            inspectPageState,
            { selector: p.selector ?? null },
            { timeout },
          );
        const frameList = () =>
          page
            .frames()
            .slice(0, 20)
            .map((frame) => ({
              frame: frameIds.get(frame) ?? (frameIds.set(frame, `frame-${++frameSequence}`), frameIds.get(frame)),
              url: safeBrowserUrl(frame.url()),
              name: diagnosticText(frame.name(), 120),
            }));
        const targets = async (markers = false) => {
          const tab = activeTab();
          const store = markers ? tab.markers : tab.refs;
          const finding = action === "find";
          const root = action === "snapshot" && hasLocatorTarget() ? await locate() : surface.locator(":root");
          const set = finding
            ? await root.evaluateHandle(collectFindTargets, { query: p.query, role: p.role, limit: p.limit ?? 5 }, { timeout })
            : await root.evaluateHandle(collectBrowserTargets, { limit: MARKER_LIMIT, viewportOnly: markers }, { timeout });
          try {
            const { rows: collected, ...meta } = await set.evaluate(({ rows, truncated, visited, names }) => ({ rows, truncated, visited, names }));
            if (finding && !collected.length) return { rows: [], ...meta };
            const elements = await set.getProperty("elements");
            try {
              const handles = await elements.getProperties();
              const old = finding ? [] : [...store.values()];
              if (!markers && !finding) { // remember what each ref meant, for the stale-reference recovery above
                // Keep the full URL in memory for identity checks; diagnostic URLs are
                // redacted and can collapse distinct query-string or fragment states.
                const where = tab.page.url();
                for (const [ref, row] of store) tab.retired.set(ref, { identity: row.identity, url: where });
                while (tab.retired.size > 400) tab.retired.delete(tab.retired.keys().next().value);
              }
              if (!finding) store.clear();
              const rows = collected.map((row, index) => {
                const ref = markers ? index + 1 : `ref-${++refSequence}`;
                const { bounds, inViewport, role, disabled, find, ...compact } = row;
                store.set(ref, { handle: handles.get(String(index)).asElement(), identity: { tag: row.tag, name: row.name, role, ...(find && !find.visible ? { hidden: true } : {}) } });
                if (find) return { ref, tag: row.tag, ...find, bounds, inViewport };
                return { [markers ? "id" : "ref"]: ref, ...compact, ...(role ? { role } : {}), ...(disabled ? { disabled: true } : {}), ...(markers ? { bounds } : inViewport ? {} : { inViewport: false }) };
              });
              if (finding) {
                while (store.size > 400) {
                  const [oldestKey, oldestRow] = store.entries().next().value;
                  store.delete(oldestKey);
                  old.push(oldestRow);
                }
              }
              await Promise.all(old.map(({ handle }) => handle.dispose().catch(() => {})));
              return { rows, ...meta };
            } finally { await elements.dispose(); }
          } finally { await set.dispose(); }
        };
        let beforeChange;
        const prepareChange = async (steps) => {
          const sourcePage = page, sourceTab = activeTab();
          const defaultFrame = surface === page ? page.mainFrame() : surface;
          const candidates = await Promise.all(steps.filter(q => CHANGE_ACTIONS.has(q?.action)).map(async (q) => {
            try {
              if (q.ref || Number.isInteger(q.marker)) {
                const handle = (q.ref ? sourceTab.refs.get(q.ref) : sourceTab.markers.get(q.marker))?.handle;
                if (handle) return { target: handle, frame: await handle.ownerFrame() };
              } else if (hasLocatorTarget(q)) {
                const handle = await (await locate(q)).elementHandle({ timeout: 200 });
                probeHandles.push(handle);
                return { target: handle, frame: defaultFrame };
              } else if (q.action === 'press') return { target: null, frame: defaultFrame };
              else if (q.action === 'click' && Number.isInteger(q.x) && Number.isInteger(q.y))
                return { target: { x: q.x, y: q.y }, frame: defaultFrame };
            } catch { /* A probe never blocks the real action from resolving its target. */ }
          }));
          const frame = candidates[0]?.frame ?? defaultFrame;
          const controls = [...new Set(candidates.filter(candidate => candidate?.frame === frame).map(candidate => candidate.target))];
          return { sourcePage, sourceTab, frame, controls, url: frame.url(), pageUrl: sourcePage.url(), tabSequence,
            downloads: sourceTab.logs.summary().counts['download-cancelled'] ?? 0,
            state: await frame.evaluate(collectChangeState, controls) };
        };
        const changeAfter = (before, after) => {
          const { sourcePage, sourceTab, frame } = before;
          const url = browserUrlChange(before.pageUrl, sourcePage.url()) ?? browserUrlChange(before.url, frame.url());
          // Navigation can destroy both the target handles and the old document.
          if (!after || before.state.documentTime !== after.documentTime) return url;
          const events = url ? [url] : [];
          if (tabSequence > before.tabSequence) events.push('popup tab opened');
          if ((sourceTab.logs.summary().counts['download-cancelled'] ?? 0) > before.downloads) events.push('download started (cancelled)');
          return summarizeChange(before.state, after, events);
        };
        if (mayMutate(action, waitKind) || action === 'upload' || action === 'batch') pendingMutationPage = page;
        let changeStarted = CHANGE_ACTIONS.has(action);
        if (changeStarted) beforeChange = await prepareChange([p]).catch(() => undefined);
        let result;
        stage = action;
        if (action === "open" && p.url === undefined) {
          record("blank-tab");
        } else if (["open", "navigate", "new_tab"].includes(action)) {
          stage = "navigation";
          const response = await goTo(page, p.url, {
            waitUntil: "domcontentloaded",
            timeout: 15000,
          });
          record("navigation", {
            url: safeBrowserUrl(page.url()),
            status: response?.status(),
          });
        } else if (action === "tabs") {
          result = { tabs: tabList(), limit: 8 };
        } else if (action === "switch_tab") {
          if (!p.tab) throw fault("switch_tab requires tab from tabs");
          await page.bringToFront();
        } else if (action === "close_tab") {
          if (attachedOverCdp && !agentOwnedPages.has(page) && !p.tab) throw fault("Name the attached tab explicitly before closing it.");
          await page.close({ runBeforeUnload: false });
          result = { tabs: tabList(), closed: true };
        } else if (["back", "forward", "reload"].includes(action)) {
          const method = { back: "goBack", forward: "goForward", reload: "reload" }[action];
          workspaceTrust.traversing.add(page);
          try { await page[method]({ waitUntil: "domcontentloaded", timeout }); }
          finally { workspaceTrust.traversing.delete(page); }
        } else if (action === "dialog") {
          if (!["accept", "dismiss", "clear"].includes(p.mode)) throw fault("dialog requires mode accept, dismiss or clear");
          activeTab().dialog = p.mode === "clear" ? null : { mode: p.mode, text: p.text };
          result = { dialog: { mode: p.mode, scope: "Next dialog in this tab; consumed once. Default is dismiss. Use clear to disarm." } };
        } else if (action === "click") {
          if (!hasLocatorTarget() && Number.isInteger(p.x) && Number.isInteger(p.y)) {
            const { x, y } = readCoords();
            await page.mouse.click(x, y, { button: p.button ?? "left", clickCount: p.clickCount ?? 1 });
          } else {
            await (await locate()).click({ timeout, button: p.button ?? "left", clickCount: p.clickCount ?? 1 });
          }
          record("click");
        } else if (action === "hover") {
          if (hasLocatorTarget()) {
            await (await locate()).hover({ timeout });
          } else {
            const { x, y } = readCoords();
            await page.mouse.move(x, y);
          }
          record("hover");
        } else if (action === "scroll") {
          if (hasLocatorTarget()) {
            await (await locate()).scrollIntoViewIfNeeded({ timeout });
          } else {
            const dx = p.dx ?? 0;
            const dy = p.dy ?? page.viewportSize()?.height ?? 800;
            if (!Number.isInteger(dx) || !Number.isInteger(dy))
              throw fault("Page scroll needs integer dx/dy wheel deltas");
            await page.mouse.wheel(dx, dy);
          }
          record("scroll");
        } else if (action === "drag") {
          if (!Number.isInteger(p.toX) || !Number.isInteger(p.toY) || p.toX < 0 || p.toY < 0)
            throw fault("drag needs integer toX/toY of at least 0 (CSS pixels)");
          let from;
          if (hasLocatorTarget()) {
            const box = await (await locate()).boundingBox({ timeout });
            if (!box) throw fault("Drag source has no visible bounds");
            from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          } else {
            from = readCoords();
          }
          await page.mouse.move(from.x, from.y);
          await page.mouse.down();
          try {
            await page.mouse.move(p.toX, p.toY, { steps: 12 });
          } finally {
            await page.mouse.up();
          }
          record("drag");
        } else if (action === "fill") {
          if (typeof p.text !== "string" || p.text.length > 8000)
            throw fault("fill text limit is 8000 characters");
          await (await locate()).fill(p.text, { timeout });
          record("fill");
        } else if (action === "press") {
          if (typeof p.key !== "string" || p.key.length > 80)
            throw fault("Invalid key");
          if (hasLocatorTarget()) await (await locate()).press(p.key, { timeout });
          else await page.keyboard.press(p.key);
          record("press");
        } else if (action === "select") {
          if (typeof p.option !== "string" || p.option.length > 256)
            throw fault("select requires an observed option label, at most 256 characters");
          await (await locate()).evaluate((element, label) => {
            if (element.tagName !== "SELECT") throw Error("select requires a native select control");
            const options = Array.from(element.options).filter(option => option.label === label);
            if (options.length !== 1) throw Error("select requires one unique option label; inspect the control");
            if (options[0].disabled || options[0].closest("optgroup[disabled]")) throw Error("Selected option is disabled");
          }, p.option, { timeout });
          await (await locate()).selectOption({ label: p.option }, { timeout });
          record("select");
        } else if (action === "upload") {
          await upload(p, timeout);
        } else if (action === "check") {
          if (typeof p.checked !== "boolean") throw fault("check requires a boolean checked state");
          await (await locate()).setChecked(p.checked, { timeout });
          record("check");
        } else if (action === "verify") {
          if (p.kind === 'function') {
            if (typeof p.script !== 'string' || !p.script || p.script.length > 8000 || p.text !== undefined || p.state !== undefined)
              throw fault('Function verification requires script returning a boolean; omit text and state');
            const observed = await evaluateScript(surface, p.script, timeout, 100);
            if (!['true', 'false'].includes(observed.text) || observed.truncated)
              throw fault('Function verification must return a boolean; truthy values are not proof');
            result = { verification: { matches: observed.text === 'true', comparison: 'boolean', evidence: 'Caller predicate observed on the current page; not proof of submission or publication' } };
          } else if (p.state !== undefined && p.text === undefined) {
            if (!['attached', 'detached', 'visible', 'hidden'].includes(p.state) || p.script !== undefined || p.kind && p.kind !== 'element')
              throw fault('Element verification state must be attached, detached, visible or hidden');
            const target = await locate();
            const count = typeof target.count === 'function' ? await target.count() : 1;
            if (count > 1) throw fault(`Verification resolved to ${count} elements; choose one exact target`);
            const visible = count === 1 && await target.isVisible();
            const matches = p.state === 'attached' ? count === 1 : p.state === 'detached' ? count === 0 : p.state === 'visible' ? visible : !visible;
            result = { verification: { matches, comparison: 'state', expected: p.state, observed: count === 0 ? 'detached' : visible ? 'visible' : 'hidden', evidence: 'Current target state only; not proof of submission or publication' } };
          } else {
            if (typeof p.text !== "string" || p.text.length > 8000 || p.script !== undefined || p.state !== undefined || p.kind && !['element', 'text'].includes(p.kind))
              throw fault("verify requires text, an element state, or kind:function with script returning a boolean");
            result = { verification: await (await locate()).evaluate(verifyBrowserText, { text: p.text }, { timeout }) };
          }
        } else if (action === "wait") {
          const kind = p.kind ?? "element";
          if (kind === "url") {
            if (typeof p.url !== "string") throw fault("URL wait requires url (exact URL or Playwright glob)");
            await surface.waitForURL(p.url, { timeout, waitUntil: "domcontentloaded" });
          } else if (kind === "load") {
            if (!["domcontentloaded", "load", "networkidle"].includes(p.state ?? "load")) throw fault("Invalid load state");
            await surface.waitForLoadState(p.state ?? "load", { timeout });
          } else if (kind === "text") {
            if (typeof p.text !== "string" || !p.text) throw fault("Text wait requires nonempty text");
            await waitForState(surface.getByText(p.text, { exact: false }), p.state, timeout);
          } else if (kind === "function") {
            if (typeof p.script !== "string" || !p.script || p.script.length > 8000) throw fault("Function wait requires script (return a boolean)");
            const handle = await surface.waitForFunction(new Function(expressionBody(p.script, Function)), null, { timeout, polling: 100 });
            await handle.dispose();
          } else if (kind === "element") {
            if (!["attached", "detached", "visible", "hidden"].includes(p.state ?? "visible")) throw fault("Invalid wait state");
            const target = await locate();
            if (p.ref || p.marker) {
              if (["attached", "detached"].includes(p.state)) throw fault("Use an observed selector for attached/detached waits");
              await target.waitForElementState(p.state ?? "visible", { timeout });
            } else await waitForState(target, p.state, timeout);
          } else throw fault("Invalid wait kind");
        } else if (action === "viewport") {
          if (
            ![p.width, p.height].every(
              (n) => Number.isInteger(n) && n >= 240 && n <= 2560,
            )
          )
            throw fault("Viewport dimensions must be 240–2560 pixels");
          await page.setViewportSize({ width: p.width, height: p.height });
        } else if (action === "inspect") {
          result = {
            inspection: await (await locate()).evaluate(
              inspectBrowserElement,
              { properties: p.properties ?? [] },
              { timeout },
            ),
          };
        } else if (action === "evaluate") {
          if (typeof p.script !== "string" || p.script.length === 0 || p.script.length > 8000)
            throw fault("evaluate requires a script of 1–8000 characters");
          const maxChars = p.maxChars ?? 8000;
          if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > 64000)
            throw fault("Invalid maxChars: use 100–64000");
          result = { evaluation: await evaluateScript(surface, p.script, timeout, maxChars) };
          record("evaluate");
        } else if (action === "html") {
          const maxChars = p.maxChars ?? 8000;
          if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > 64000)
            throw fault("Invalid maxChars: use 100–64000");
          result = await (await locate()).evaluate((el, maxChars) => {
            const markup = el.outerHTML;
            return { html: markup.slice(0, maxChars), truncated: markup.length > maxChars, chars: markup.length };
          }, maxChars);
        } else if (action === "find") {
          const { rows, names } = await targets();
          result = { matches: rows };
          if (!rows.length) result.message = names.length
            ? `Nothing matched; closest names: ${names.map(name => JSON.stringify(name)).join(", ")}.`
            : "Nothing matched; no nearby named controls.";
        } else if (action === "read") {
          const maxChars = p.maxChars ?? 8000, offset = p.offset ?? 0;
          if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > 64000 || !Number.isInteger(offset) || offset < 0)
            throw fault("Invalid read offset or maxChars");
          result = { reading: await (hasLocatorTarget() ? await locate() : surface.locator(":root")).evaluate(readBrowserPage, { offset, maxChars, query: p.query }) };
        } else if (action === "markers") {
          if (p.frame)
            throw fault("markers captures the main frame; omit frame");
          const collected = await targets(true);
          try {
            await page.evaluate(paintMarkers, collected.rows);
            result = {
              ...await captureScreenshot(page),
              markers: collected.rows,
              markerCount: collected.rows.length,
              visited: collected.visited,
              limit: MARKER_LIMIT,
              truncated: collected.truncated,
            };
          } finally {
            await page.evaluate(clearMarkers).catch(() => {});
          }
          record("markers");
        } else if (action === "observe") {
          const state = await surface
            .locator(":root")
            .evaluate(inspectPageState, {}, { timeout });
          const shot = await captureScreenshot(page);
          const cursor = logs.summary().cursor;
          const recent = logs.read({
            since: Math.max(0, cursor - 30),
            limit: 30,
            includeText: true,
          });
          result = {
            pageState: state,
            frames: frameList(),
            ...shot,
            consoleErrors: recent.events.filter(
              (event) =>
                event.kind === "console-error" ||
                event.kind === "page-script-error",
            ),
            diagnosticsNote:
              "Latest console/page errors only; use logs/network for full bounded history.",
          };
        } else if (action === "logs" || action === "network") {
          const data = (action === "logs" ? logs : network).read(p);
          result = {
            [action]: data.events,
            ...Object.fromEntries(
              Object.entries(data).filter(([key]) => key !== "events"),
            ),
            limitations:
              "Bounded event history; bodies, cookies, authorization headers and URL parameters omitted. includeText enables best-effort minimized console/script messages; application prose can still contain private data.",
          };
        } else if (action === "screenshot") {
          result = await captureScreenshot(
            hasLocatorTarget() ? await locate() : page
          );
        } else if (action === "batch") {
          if (!Array.isArray(p.steps) || p.steps.length < 1 || p.steps.length > 10)
            throw fault("batch requires steps array of 1–10 browser actions");
          const stepResults = [];
          batch = { completed: 0, mutated: false };
          for (let i = 0; i < p.steps.length; i++) {
            batch.completed = i;
            const s = p.steps[i];
            if (!s || typeof s !== "object" || typeof s.action !== "string")
              throw fault(`batch step ${i + 1} requires an action`);
            const stepAction = s.action;
            // The page a step ran on; a link, a redirect or a navigate inside the batch may leave it.
            const ranOn = pageKey(page);
            if (!["navigate", "reload", "viewport", "click", "fill", "press", "select", "upload", "check", "hover", "scroll", "drag", "wait", "verify", "evaluate", "dialog"].includes(stepAction))
              throw fault(`Unsupported batch step action: ${stepAction}. A batch takes navigate, reload, viewport, click, fill, press, select, upload, check, hover, scroll, drag, wait, verify, evaluate and dialog; send anything else as its own call`);
            if (s.files !== undefined && stepAction !== "upload") throw fault(`batch step ${i + 1}: files is only valid for upload`);
            lease.consume(stepAction === "verify" && s.kind === "function" ? "evaluate" : stepAction);
            // A batch-wide timeoutMs sized for a script is capped for the other steps instead of failing the batch.
            const inherited = p.timeoutMs === undefined ? undefined : Math.min(p.timeoutMs, maxTimeoutFor(stepAction));
            const stepTimeout = s.timeoutMs ?? inherited ?? (stepAction === "evaluate" ? 15_000 : 5000);
            if (!Number.isInteger(stepTimeout) || stepTimeout < 100 || stepTimeout > maxTimeoutFor(stepAction))
              throw fault(`Invalid timeoutMs: use 100–${maxTimeoutFor(stepAction)}`);
            stage = `batch:${stepAction}`;
            batch.mutated ||= mayMutate(stepAction, s.kind);
            if (!changeStarted && CHANGE_ACTIONS.has(stepAction)) {
              changeStarted = true;
              beforeChange = await prepareChange(p.steps.slice(i)).catch(() => undefined);
            }
            if (stepAction === "navigate") {
              await goTo(page, s.url, { waitUntil: "domcontentloaded", timeout: 15000 });
              record("navigation", { url: safeBrowserUrl(page.url()) });
            } else if (stepAction === "reload") {
              workspaceTrust.traversing.add(page);
              try { await page.reload({ waitUntil: "domcontentloaded", timeout: stepTimeout }); }
              finally { workspaceTrust.traversing.delete(page); }
            } else if (stepAction === "viewport") {
              if (![s.width, s.height].every((n) => Number.isInteger(n) && n >= 240 && n <= 2560)) throw fault("Viewport dimensions must be 240–2560 pixels");
              await page.setViewportSize({ width: s.width, height: s.height });
            } else if (stepAction === "dialog") {
              if (!["accept", "dismiss", "clear"].includes(s.mode)) throw fault("dialog requires mode accept, dismiss or clear");
              activeTab().dialog = s.mode === "clear" ? null : { mode: s.mode, text: s.text };
            } else if (stepAction === "click") {
              if (!hasLocatorTarget(s) && Number.isInteger(s.x) && Number.isInteger(s.y)) {
                const { x, y } = readCoords(s);
                await page.mouse.click(x, y, { button: s.button ?? "left", clickCount: s.clickCount ?? 1 });
              } else {
                await (await locate(s)).click({ timeout: stepTimeout, button: s.button ?? "left", clickCount: s.clickCount ?? 1 });
              }
              record("click");
            } else if (stepAction === "fill") {
              if (typeof s.text !== "string" || s.text.length > 8000) throw fault("fill text limit is 8000 characters");
              await (await locate(s)).fill(s.text, { timeout: stepTimeout });
              record("fill");
            } else if (stepAction === "press") {
              if (typeof s.key !== "string" || s.key.length > 80) throw fault("Invalid key");
              if (hasLocatorTarget(s)) await (await locate(s)).press(s.key, { timeout: stepTimeout });
              else await page.keyboard.press(s.key);
              record("press");
            } else if (stepAction === "select") {
              if (typeof s.option !== "string" || s.option.length > 256) throw fault("select requires an observed option label, at most 256 characters");
              await (await locate(s)).selectOption({ label: s.option }, { timeout: stepTimeout });
              record("select");
            } else if (stepAction === "upload") {
              await upload(s, stepTimeout);
            } else if (stepAction === "check") {
              if (typeof s.checked !== "boolean") throw fault("check requires a boolean checked state");
              await (await locate(s)).setChecked(s.checked, { timeout: stepTimeout });
              record("check");
            } else if (stepAction === "hover") {
              if (hasLocatorTarget(s)) await (await locate(s)).hover({ timeout: stepTimeout });
              else { const { x, y } = readCoords(s); await page.mouse.move(x, y); }
              record("hover");
            } else if (stepAction === "scroll") {
              if (hasLocatorTarget(s)) await (await locate(s)).scrollIntoViewIfNeeded({ timeout: stepTimeout });
              else await page.mouse.wheel(s.dx ?? 0, s.dy ?? page.viewportSize()?.height ?? 800);
              record("scroll");
            } else if (stepAction === "drag") {
              if (!Number.isInteger(s.toX) || !Number.isInteger(s.toY) || s.toX < 0 || s.toY < 0)
                throw fault("drag needs integer toX/toY of at least 0 (CSS pixels)");
              let from;
              if (hasLocatorTarget(s)) {
                const box = await (await locate(s)).boundingBox({ timeout: stepTimeout });
                if (!box) throw fault("Drag source has no visible bounds");
                from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
              } else from = readCoords(s);
              await page.mouse.move(from.x, from.y);
              await page.mouse.down();
              try { await page.mouse.move(s.toX, s.toY, { steps: 12 }); } finally { await page.mouse.up(); }
              record("drag");
            } else if (stepAction === "wait") {
              const kind = s.kind ?? "element";
              if (kind === "url") await surface.waitForURL(s.url, { timeout: stepTimeout, waitUntil: "domcontentloaded" });
              else if (kind === "load") await surface.waitForLoadState(s.state ?? "load", { timeout: stepTimeout });
              else if (kind === "text") await waitForState(surface.getByText(s.text, { exact: false }), s.state, stepTimeout);
              else if (kind === "function") {
                const handle = await surface.waitForFunction(new Function(expressionBody(s.script, Function)), null, { timeout: stepTimeout, polling: 100 });
                await handle.dispose();
              } else {
                const target = await locate(s);
                if (s.ref || s.marker) await target.waitForElementState(s.state ?? "visible", { timeout: stepTimeout });
                else await waitForState(target, s.state, stepTimeout);
              }
            } else if (stepAction === "verify") {
              if (s.kind === "function") {
                const observed = await evaluateScript(surface, s.script, stepTimeout, 100);
                if (!["true", "false"].includes(observed.text) || observed.truncated)
                  throw fault("Function verification must return a boolean");
                stepResults.push({ step: i + 1, action: "verify", matches: observed.text === "true", page: ranOn });
                continue;
              }
              const ver = await (await locate(s)).evaluate(verifyBrowserText, { text: s.text }, { timeout: stepTimeout });
              stepResults.push({ step: i + 1, action: "verify", matches: ver.matches, page: ranOn });
              continue;
            } else if (stepAction === "evaluate") {
              const ev = await evaluateScript(surface, s.script, stepTimeout, s.maxChars ?? 2000);
              record("evaluate");
              stepResults.push({ step: i + 1, action: "evaluate", evaluation: ev, page: ranOn });
              continue;
            }
            stepResults.push({ step: i + 1, action: stepAction, ok: true, page: ranOn });
          }
          batch.completed = p.steps.length;
          stage = "observation";
          const state = await surface.locator(":root").evaluate(inspectPageState, { summary: true }, { timeout });
          result = {
            batch: { stepsCompleted: stepResults.length, stepResults },
            pageState: state,
            frames: frameList(),
          };
        } else if (!["snapshot", "renew"].includes(action))
          throw fault("Unsupported browser action");
        if (!result) {
          stage = "observation";
          // Observe the whole document after mutations; a target may have disappeared.
          const state =
            action === "snapshot"
              ? await snapshot()
              : await surface
                  .locator(":root")
                  .evaluate(inspectPageState, { summary: true }, { timeout });
          result = {
            pageState: state,
            frames: frameList(),
          };
        }
        if (['observe','screenshot'].includes(action)) {
          // Reuse the current capture page and the same bounded visual checks
          // as render_see; interactive/GPU review must not bypass UI policy cues.
          try {
            const noise = await (action === 'screenshot' && hasLocatorTarget() ? await locate() : surface.locator(':root')).evaluate(inspectNoiseState, {}, {timeout});
            if (noise.findings.length || noise.truncated) result.noise = noise;
          } catch { result.noise = {status:'unavailable',findings:[],scope:'DOM noise inspection did not complete; no clean-page claim.'}; }
        }
        const afterChange = beforeChange && await beforeChange.frame.evaluate(collectChangeState, beforeChange.controls).catch(() => undefined);
        if (result.pageState) {
          stage = "observation";
          const [captured, help] = await Promise.all([
            targets(),
            surface.locator(":root").evaluate(browserHumanHelp, undefined, { timeout }).catch(() => null),
          ]);
          result.targets = captured.rows;
          result.targetsTruncated = captured.truncated;
          result.humanHelp = help;
          result.tabs = tabList();
        }
        if (beforeChange) {
          try {
            const changed = changeAfter(beforeChange, afterChange);
            if (changed !== undefined) result.changed = changed;
          } catch { /* Only the supplemental observation is unavailable. */ }
        }
        if (action === "renew") {
          // Renew only after a successful observation, without navigation or replay.
          lease.renew();
          armExpiry();
        }
        const turnedAway = workspaceTrust.turnedAway;
        workspaceTrust.turnedAway = false;
        result = {
          ok: true,
          ...(turnedAway ? { workspacePageRefused: WORKSPACE_REFUSAL } : {}),
          ...(action === "open" ? { connectionMode } : {}),
          ...(cookieProblem ? { cookieProblem } : {}),
          tab: activeTab()?.id,
          url: page ? safeBrowserUrl(page.url()) : undefined,
          pageIdentity: page ? pageKey(page) : undefined,
          ...workspaceTrust.takeServed(),
          diagnostics: { logs: logs?.summary(), network: network?.summary() },
          untrusted: true,
          lease: lease.receipt(),
          ...(remapped ? { refRemapped: remapped, refNote: "A ref from an earlier observation was matched to the single element with the same tag, role and name; use the refs in targets from now on." } : {}),
          ...result,
        };
        output.write(JSON.stringify({ id, result }) + "\n");
      } catch (error) {
        const failure = browserFailure(error, stage, action, waitKind, batch);
        if (uploadDispatched && stage !== "observation") {
          failure.outcome = "unknown; effects may have occurred";
          failure.nextStep = "Inspect current state and logs before retrying; do not replay a mutation automatically.";
        }
        if (
          stage === "observation" &&
          (["click", "fill", "press", "select", "upload", "check", "hover", "scroll", "drag", "navigate", "new_tab", "back", "forward", "reload", "batch"].includes(
            action,
          ) || (["wait", "verify"].includes(action) && waitKind === "function"))
        )
          failure.outcome = "action completed; subsequent observation failed";
        // The direct reply carries the script message; do not retain page prose in action logs.
        const { reason, ...failureWithoutReason } = failure;
        record("action-error", { failure: failure.kind === "script-error" ? failureWithoutReason : failure });
        output.write(
          JSON.stringify({
            id,
            result: {
              ok: false,
              failure,
              tab: activeTab()?.id,
              tabs: tabList(),
              url: page ? safeBrowserUrl(page.url()) : undefined,
              untrusted: true,
              lease: lease.receipt(),
            },
          }) + "\n",
        );
      } finally {
        await Promise.all(probeHandles.map(handle => handle.dispose().catch(() => {})));
      }
    }
  } finally {
    clearTimeout(lifetime);
    process.removeListener("SIGTERM", terminate);
    await close(true);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)))
  await runBrowserSession(process.stdin, process.stdout);
