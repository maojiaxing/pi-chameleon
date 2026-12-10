import assert from "node:assert/strict";
import { test } from "node:test";
import { ANTIGRAVITY_IDENTITY } from "../src/gemini/identity.ts";
import { antigravityPrompt } from "../src/gemini/prompts.ts";
import { geminiPayloadAdapter } from "../src/gemini/payload.ts";

const runtime = "You are a coding assistant running inside pi, a coding agent harness.\n\nKeep exact whitespace:  two spaces.\nQuoted: \"You are Claude Code\" and \"You are Antigravity\".";

test("Gemini prompt wraps Antigravity identity, core bridge, and verbatim Pi runtime in systemInstruction.parts", () => {
	const result = antigravityPrompt(runtime);
	assert.equal(result.parts.length, 3);
	assert.equal(result.parts[0].text, ANTIGRAVITY_IDENTITY);
	assert.match(result.parts[1].text, /# Runtime instructions/);
	assert.ok(!result.parts[1].text.includes(runtime));
	assert.equal(result.parts[2].text, runtime);
});

test("empty runtime uses only the two fixed Antigravity parts without inventing conversation or capabilities", () => {
	for (const input of [undefined, null, "", { parts: [] }]) {
		const result = antigravityPrompt(input);
		assert.equal(result.parts.length, 2);
		assert.equal(result.parts[0].text, ANTIGRAVITY_IDENTITY);
		assert.match(result.parts[1].text, /# Runtime instructions/);
		assert.doesNotMatch(JSON.stringify(result), /x-anthropic-billing-header|<total_tokens>|Understood/);
	}
});

test("antigravityPrompt is strictly idempotent across repeated assembly and preserves contents untouched", () => {
	const source = {
		systemInstruction: { parts: [{ text: runtime }] },
		contents: [
			{ role: "user", parts: [{ text: "first" }] },
			{ role: "model", parts: [{ text: "reply" }] },
			{ role: "user", parts: [{ text: "second" }] },
		],
	};
	const before = structuredClone(source);
	const adapter = geminiPayloadAdapter();
	const oncePrepared = adapter.prepare(source, false);
	const once = oncePrepared.finish(oncePrepared.value) as Record<string, unknown>;
	const twicePrepared = adapter.prepare(once, false);
	const twice = twicePrepared.finish(twicePrepared.value) as Record<string, unknown>;
	assert.deepEqual(twice, once);
	assert.deepEqual(source, before);
	assert.deepEqual(once.contents, source.contents);
	const parts = (once.systemInstruction as { parts: { text: string }[] }).parts;
	assert.equal(parts.length, 3);
	assert.equal(parts[2].text, runtime);
});

test("systemInstruction with multiple runtime parts joins them without losing text or mutating input", () => {
	const source = { role: "system", parts: [{ text: "part one" }, { text: "part two" }] };
	const before = structuredClone(source);
	const result = antigravityPrompt(source);
	assert.equal(result.parts.length, 3);
	assert.equal(result.parts[2].text, "part one\n\npart two");
	assert.deepEqual(source, before);
});

test("unsupported systemInstruction shapes or non-text parts fail rather than dropping data", () => {
	for (const invalid of [
		42,
		[],
		{ parts: "not-an-array" },
		{ parts: [{ inlineData: { mimeType: "image/png", data: "AAAA" } }] },
		{ parts: [{ text: "ok", extra: true }] },
		{ parts: [{ text: "ok" }], extraField: 1 },
		{ role: "model", parts: [{ text: "ok" }] },
	]) {
		assert.throws(() => antigravityPrompt(invalid), /Gemini systemInstruction/);
	}
});
