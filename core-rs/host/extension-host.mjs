#!/usr/bin/env node
// Extension host entry point: `node core-rs/host/extension-host.mjs`, started by yunuspi-core.
// Standard input and output carry the protocol of docs/EXTENSION-HOST.md; standard error passes through.
import { StringDecoder } from "node:string_decoder";
import { flushRawStdout, takeOverStdout } from "../../core/coding-agent/src/core/output-guard.js";
import { ExtensionHost } from "./host.mjs";

// Extensions and their logs can tell which core they serve.
process.env.YUNUSPI_CORE_KIND = "rust";

// An extension that prints would corrupt the protocol: from here console output goes to standard error.
takeOverStdout();

const host = new ExtensionHost();
host.onExit = () => flushRawStdout().finally(() => process.exit(0));

// Lines end with LF only; a lone CR or U+2028 inside a JSON string is part of the string.
const decoder = new StringDecoder("utf8");
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += decoder.write(chunk);
  let newline = buffered.indexOf("\n");
  while (newline >= 0) {
    host.receive(buffered.slice(0, newline));
    buffered = buffered.slice(newline + 1);
    newline = buffered.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  host.close();
  flushRawStdout().finally(() => process.exit(0));
});

// The desktop may close its diagnostic pipe before the host receives EOF.
// Never report a stderr failure back to that same pipe: EPIPE would then
// starve stdin and shutdown in an endless uncaughtException loop.
process.stderr.on("error", () => {});

// A stray rejection in one extension must not take the safety checks of the others down with it.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`extension host: unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : reason}\n`);
});
process.on("uncaughtException", (error) => {
  process.stderr.write(`extension host: uncaught exception: ${error.stack ?? error.message}\n`);
});
