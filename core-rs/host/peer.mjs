// JSONL framing and request/notice multiplexing for the extension host (docs/EXTENSION-HOST.md, "Framing").
//
// One object per line, LF only. Requests are handled concurrently; notices are applied in arrival order,
// each before any request that arrived after it (a request handler starts synchronously when its line is read).
import { writeRawStdout } from "../../core/coding-agent/src/core/output-guard.js";

export const PROTOCOL_VERSION = 1;

export class Peer {
  /**
   * @param {object} options
   * @param {(text: string) => void} [options.write] where lines go; the real stdout by default
   * @param {Record<string, (p: any, ctx: {id: number, signal: AbortSignal}) => any>} options.requests
   * @param {Record<string, (p: any) => void>} options.notices `abort` reaches the table only when no running request has that id
   */
  constructor({ write = writeRawStdout, requests, notices }) {
    this.write = write;
    this.requests = requests;
    this.notices = notices;
    this.nextId = -1;
    this.pending = new Map();
    this.running = new Map();
    this.closed = false;
  }

  /** Feed one received line. Never throws: a malformed line is reported on stderr and skipped. */
  receive(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      process.stderr.write(`extension host: unreadable line (${error.message}): ${line.slice(0, 120)}\n`);
      return;
    }
    if (message?.t === "req") this.#handleRequest(message);
    else if (message?.t === "res") this.#handleResponse(message);
    else if (message?.t === "note") this.#handleNotice(message);
    else process.stderr.write(`extension host: unknown frame type ${JSON.stringify(message?.t)}\n`);
  }

  #handleRequest({ id, m, p }) {
    const handler = this.requests[m];
    if (typeof id !== "number") return;
    if (!handler) {
      this.#reply({ t: "res", id, ok: false, e: `unknown method: ${m}` });
      return;
    }
    const controller = new AbortController();
    this.running.set(id, controller);
    // Starting through an async wrapper runs the handler synchronously up to its first await.
    (async () => handler(p ?? {}, { id, signal: controller.signal }))().then(
      (value) => this.#reply({ t: "res", id, ok: true, v: value === undefined ? {} : value }),
      (error) => this.#reply({ t: "res", id, ok: false, e: error instanceof Error ? error.message : String(error) }),
    ).finally(() => this.running.delete(id));
  }

  #handleResponse({ id, ok, v, e }) {
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    if (ok) waiter.resolve(v);
    else waiter.reject(new Error(typeof e === "string" ? e : "request failed"));
  }

  #handleNotice({ m, p }) {
    if (m === "abort") {
      const running = this.running.get(p?.id);
      if (running) {
        running.abort(new Error("aborted by the core"));
        return;
      }
    }
    const handler = this.notices[m];
    if (!handler) return;
    try {
      handler(p ?? {});
    } catch (error) {
      process.stderr.write(`extension host: notice ${m} failed: ${error instanceof Error ? error.stack ?? error.message : error}\n`);
    }
  }

  #reply(frame) {
    if (this.closed) return;
    this.write(`${JSON.stringify(frame)}\n`);
  }

  /** Ask the core. Resolves with the value, rejects with the core's error text or when the pipe closes. */
  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("the core is gone"));
    const id = this.nextId--;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write(`${JSON.stringify({ t: "req", id, m: method, p: params })}\n`);
    });
  }

  notify(method, params = {}) {
    if (this.closed) return;
    this.write(`${JSON.stringify({ t: "note", m: method, p: params })}\n`);
  }

  /** The core's pipe ended: fail every question still waiting and cancel running requests. */
  close() {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.reject(new Error("the core is gone"));
    this.pending.clear();
    for (const controller of this.running.values()) controller.abort(new Error("the core is gone"));
    this.running.clear();
  }
}
