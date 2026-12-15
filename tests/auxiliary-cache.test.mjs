import test from "node:test";
import assert from "node:assert/strict";
import { ModelRegistry } from "../core/coding-agent/src/core/model-registry.js";
import { ExtensionRunner } from "../core/coding-agent/src/core/extensions/runner.js";

test("extension helpers reuse isolated session hints without caching answers or overriding retention", async () => {
	let id = "private-parent", calls = 0;
	const runner = new ExtensionRunner([], {}, process.cwd(), { getSessionId: () => id }, {});
	const dispatch = async (_, context, options) => ({ content: context.messages, key: options?.sessionId, call: ++calls });
	const registry = new ModelRegistry({ complete: dispatch, completeSimple: dispatch }, () => runner);
	const codex = { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-astra", baseUrl: "https://chatgpt.com/backend-api" };
	const router = { provider: "openrouter", api: "openai-completions", id: "deepseek/deepseek-v4-flash", baseUrl: "https://openrouter.ai/api/v1" };
	const ask = (model, options, systemPrompt = "advisor", content = "request", method = "completeSimple") =>
		registry[method](model, { systemPrompt, messages: [{ role: "user", content }] }, options);
	for (const model of [codex, router, { ...codex, provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" }]) {
		const first = await ask(model);
		assert.match(first.key, /^yp-aux-[0-9a-f]{40}$/);
		const second = await ask(model, {}, "advisor", "new question", "complete");
		assert.equal(second.key, first.key);
		assert.equal(second.content[0].content, "new question");
		assert.equal(second.call, first.call + 1);
		assert.notEqual((await ask(model, {}, "observer")).key, first.key);
		assert.notEqual((await ask({ ...model, id: "another" })).key, first.key);
		assert.equal((await ask(model, { sessionId: "explicit" })).key, "explicit");
		assert.equal((await ask(model, { cacheRetention: "none" })).key, undefined);
		id += "x";
		assert.notEqual((await ask(model)).key, first.key);
	}
	assert.equal((await ask({ ...router, baseUrl: "https://api.deepseek.com" })).key, undefined);
	assert.equal((await ask({ ...router, baseUrl: "https://openrouter.ai.example" })).key, undefined);
	id = "";
	assert.equal((await ask(codex)).key, undefined);
});
