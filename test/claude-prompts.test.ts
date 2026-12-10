import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { claudeCodeStreamSimple } from "../src/claude/stream.ts";
import { claudePayloadAdapter, enforceCacheControlLimit } from "../src/claude/payload.ts";
import { claudeCodeFingerprint, claudeCodePrompt, CLAUDE_CODE_SYSTEM_PROMPT_EXPANSION } from "../src/claude/prompts.ts";
import { CLAUDE_CODE_VERSION, finalizeClaudePayload } from "../src/claude/identity.ts";
import {
	API_KEY, SESSION_ID, CLAUDE_IDENTITY, claudeModel, claudeTextResponse,
	capture, object, array,
} from "./fixtures.ts";

async function request(prompt?: string, modelId = "claude-opus-5-5") {
	const mock = capture(claudeTextResponse);
	const base = claudeModel();
	const result = await claudeCodeStreamSimple({ ...base, id: modelId }, normalizeContext({
		systemPrompt: prompt, messages: [{ role: "user", content: "hello world, please help", timestamp: 1 }],
	}), { apiKey: API_KEY, reasoning: "high", sessionId: SESSION_ID, fetch: mock.fetch }).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	return mock.requests[0].body;
}

test("Aether mimicry rewrites system into 3 blocks with billing fingerprint and migrates Pi instructions", async () => {
	const prompt = "You are an expert coding assistant operating inside pi. Help users.\n\n<cwd>/actual/project</cwd>";
	const body = await request(prompt);
	const system = array(body.system).map(object);
	assert.equal(system.length, 3);
	const expectedFp = claudeCodeFingerprint("hello world, please help", CLAUDE_CODE_VERSION);
	assert.equal(system[0].text, `x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.${expectedFp}; cc_entrypoint=cli;`);
	assert.equal(system[0].cache_control, undefined);
	assert.equal(system[1].text, CLAUDE_IDENTITY);
	assert.equal(system[1].cache_control, undefined);
	assert.equal(system[2].text, CLAUDE_CODE_SYSTEM_PROMPT_EXPANSION);
	assert.deepEqual(system[2].cache_control, { type: "ephemeral", ttl: "5m" });

	const messages = array(body.messages).map(object);
	assert.equal(messages.length, 3);
	assert.equal(messages[0].role, "user");
	assert.equal(object(array(messages[0].content)[0]).text, `[System Instructions]\n${prompt}`);
	assert.deepEqual(object(array(messages[0].content)[0]).cache_control, { type: "ephemeral" });
	assert.equal(messages[1].role, "assistant");
	assert.equal(object(array(messages[1].content)[0]).text, "Understood. I will follow these instructions.");
	assert.equal(messages[2].role, "user");
	assert.deepEqual(body.context_management, { edits: [{ type: "clear_thinking_20251015", keep: "all" }] });
});

test("fable models only get billing and identity system blocks without expansion", async () => {
	const body = await request("Keep rules.", "claude-fable-5-2");
	const system = array(body.system).map(object);
	assert.equal(system.length, 2);
	assert.match(String(system[0].text), /^x-anthropic-billing-header: cc_version=2\.1\.284\.[0-9a-f]{3}; cc_entrypoint=cli;$/);
	assert.equal(system[1].text, CLAUDE_IDENTITY);
});

test("empty runtime or existing Claude Code prefix does not inject migrated preface", async () => {
	const emptyBody = await request();
	assert.equal(array(emptyBody.system).length, 3);
	assert.deepEqual(array(emptyBody.messages).map((message) => object(message).role), ["user"]);

	const prefixed = claudeCodePrompt({
		model: "claude-sonnet-5-5",
		system: CLAUDE_IDENTITY,
		messages: [{ role: "user", content: "hi" }],
	});
	assert.equal(prefixed.system.length, 3);
	assert.equal(prefixed.messages.length, 1);
});

test("fingerprint is three hex chars derived from byte indices [4, 7, 20] padded with '0'", () => {
	const emptyFp = claudeCodeFingerprint("", CLAUDE_CODE_VERSION);
	assert.match(emptyFp, /^[0-9a-f]{3}$/);
	assert.equal(emptyFp, claudeCodeFingerprint("abc", CLAUDE_CODE_VERSION));
	assert.notEqual(
		claudeCodeFingerprint("0123456789012345678901234", CLAUDE_CODE_VERSION),
		emptyFp,
	);
});

test("prompt assembly is idempotent and synchronizes stale billing cc_version", () => {
	const source = {
		model: "claude-sonnet-5-5",
		system: [
			{ type: "text", text: "x-anthropic-billing-header: cc_version=2.0.0.abc; cc_entrypoint=cli;" },
			{ type: "text", text: CLAUDE_IDENTITY },
		],
		messages: [{ role: "user", content: "hi" }],
	};
	const before = structuredClone(source);
	const once = claudeCodePrompt(source);
	assert.equal(once.system.length, 2);
	assert.equal(once.system[0].text, `x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.abc; cc_entrypoint=cli;`);
	assert.deepEqual(once.messages, source.messages);
	assert.deepEqual(claudeCodePrompt(once), once);
	assert.deepEqual(source, before);
});

test("system blocks with unsupported fields or non-text types fail closed without mutating input", () => {
	const source = {
		system: [{ type: "text", text: "Keep rules", blocks: [{ type: "tool_reference", name: "read" }] }],
		messages: [{ role: "user", content: "task" }],
	};
	const before = structuredClone(source);
	assert.throws(() => claudeCodePrompt(source), /unsupported.*system.*field/i);
	assert.throws(() => claudeCodePrompt({ system: { text: "invalid" } }), /string or text-block array/);
	assert.throws(() => claudeCodePrompt({ system: [{ type: "image", text: "invalid" }] }), /non-text block/);
	assert.throws(() => claudeCodePrompt({ messages: "invalid" }), /messages must be an array/);
	assert.deepEqual(source, before);
});

test("sanitizer drops invalid/unsigned/dummy thinking blocks and preserves valid signed ones", () => {
	const body = finalizeClaudePayload({
		thinking: { type: "enabled" },
		messages: [{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "keep", signature: "sig_valid" },
				{ type: "thinking", thinking: "drop-empty", signature: "" },
				{ type: "thinking", thinking: "drop-dummy", signature: "skip_thought_signature_validator" },
				{ type: "redacted_thinking", data: "keep-redacted", signature: "sig_redacted" },
				{ type: "redacted_thinking", data: "drop-no-signature" },
				{ thinking: "drop-no-type" },
				{ type: "text", text: "ok" },
			],
		}],
	}, SESSION_ID) as Record<string, unknown>;
	assert.deepEqual(object(array(body.messages)[0]).content, [
		{ type: "thinking", thinking: "keep", signature: "sig_valid" },
		{ type: "redacted_thinking", data: "keep-redacted", signature: "sig_redacted" },
		{ type: "text", text: "ok" },
	]);
	assert.deepEqual(body.context_management, {
		edits: [{ type: "clear_thinking_20251015", keep: "all" }],
	});
});

test("fillFixedFields and cache breakpoint cap match Aether mimicry rules", () => {
	const adapter = claudePayloadAdapter(SESSION_ID);
	const sonnet = object(adapter.prepare({
		model: "claude-sonnet-5-5",
		messages: [{ role: "user", content: "hi" }],
		tool_choice: { type: "auto" },
	}, claudeModel(), false).value);
	assert.deepEqual(sonnet.tools, []);
	assert.equal(sonnet.temperature, 1);
	assert.equal(sonnet.max_tokens, 128_000);
	assert.ok(sonnet.tool_choice !== undefined, "sonnet-5-5 keeps tool_choice even without tools");

	const opus55 = object(adapter.prepare({
		model: "claude-opus-5-5",
		messages: [{ role: "user", content: "hi" }],
	}, claudeModel(), false).value);
	assert.equal(opus55.temperature, undefined, "opus-5-5 omits default temperature");

	const opus46 = object(adapter.prepare({
		model: "claude-opus-4-6",
		messages: [{ role: "user", content: "hi" }],
		tool_choice: { type: "auto" },
	}, claudeModel(), false).value);
	assert.equal(opus46.tool_choice, undefined, "non-5.5 models drop tool_choice when tools are empty");
	assert.equal(opus46.temperature, 1);

	const capped = enforceCacheControlLimit({
		tools: [
			{ name: "a", cache_control: { type: "ephemeral" } },
			{ name: "b", cache_control: { type: "ephemeral" } },
		],
		messages: [
			{ role: "user", content: [{ type: "text", text: "m0", cache_control: { type: "ephemeral" } }] },
			{ role: "user", content: [{ type: "text", text: "m1", cache_control: { type: "ephemeral" } }] },
			{ role: "user", content: [{ type: "text", text: "m2", cache_control: { type: "ephemeral" } }] },
		],
		system: [
			{ type: "text", text: "s0" },
			{ type: "text", text: "s1" },
			{ type: "text", text: "s2", cache_control: { type: "ephemeral", ttl: "5m" } },
		],
	});
	assert.equal(object(array(capped.tools)[0]).cache_control, undefined);
	assert.equal(object(array(capped.tools)[1]).cache_control, undefined);
	assert.ok(object(array(capped.system)[2]).cache_control !== undefined);
});

test("native effort history, thinking fields and later rules survive unchanged", async () => {
	const input = {
		model: "claude-opus-5-5",
		system: "Keep rules.",
		thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
		output_config: { effort: "low", format: { type: "json_schema" } },
		messages: [
			{ role: "system", content: [], output_config: { effort: "low" } },
			{ role: "user", content: [{ type: "text", text: "New prompt" }] },
			{ role: "system", content: [{ type: "text", text: "Real environment" }], output_config: { effort: "max", format: { type: "json_schema" } } },
		],
	};
	const before = structuredClone(input);
	const adapter = claudePayloadAdapter(SESSION_ID);
	const prepared = adapter.prepare(input, claudeModel(), false);
	const once = object(prepared.finish(prepared.value));
	assert.deepEqual(once.thinking, input.thinking);
	assert.deepEqual(once.output_config, input.output_config);
	const messages = array(once.messages).map(object);
	assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "system", "user", "system"]);
	assert.equal(object(array(messages[4].content)[0]).text, "Real environment");
	assert.deepEqual(messages[2].output_config, { effort: "low" });
	assert.deepEqual(messages[4].output_config, input.messages[2].output_config);
	assert.deepEqual(input, before);
	const repeated = adapter.prepare(once, claudeModel(), false);
	assert.deepEqual(repeated.finish(repeated.value), once);
	for (const invalid of [null, undefined]) {
		assert.throws(() => {
			const invalidPrepared = adapter.prepare(invalid, claudeModel(), false);
			invalidPrepared.finish(invalidPrepared.value);
		}, /metadata|payload/);
	}
});
