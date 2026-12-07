import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { searchEach, SEARCH_CONCURRENCY } from "../agent/extensions/pi-web-access/search-each.ts";

test("queries of one search run a few at a time, not one after another", async () => {
  let running = 0, peak = 0;
  const started = Date.now(), seen = [];
  await searchEach(["a", "b", "c", "d", "e", "f"], async (query, index) => {
    peak = Math.max(peak, ++running);
    await delay(100);
    seen[index] = query;
    running--;
  });
  assert.equal(peak, SEARCH_CONCURRENCY);
  assert.deepEqual(seen, ["a", "b", "c", "d", "e", "f"]);
  assert.ok(Date.now() - started < 450, "six 100 ms searches take two rounds, serial takes 600 ms");
});

test("a cancelled search still rejects the whole call", async () => {
  await assert.rejects(searchEach(["a", "b"], async () => { throw new DOMException("stop", "AbortError"); }), { name: "AbortError" });
});
