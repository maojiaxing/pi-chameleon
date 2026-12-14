import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { normalizeContext } from "@earendil-works/pi-ai";
import { createCodingTools } from "@earendil-works/pi-coding-agent";
import { geminiStream, geminiStreamSimple } from "../src/gemini/stream.ts";
import { geminiPayloadAdapter } from "../src/gemini/payload.ts";
import { ANTIGRAVITY_GOOG_API_CLIENT, ANTIGRAVITY_USER_AGENT } from "../src/gemini/identity.ts";
import { buildModels, CatalogFetchError, fetchCatalog } from "../src/discovery/catalog.ts";
import {
	ANTIGRAVITY_IDENTITY, API_KEY, BASE_URL, SESSION_ID,
	array, capture, context, geminiModel, geminiSse, geminiTextResponse, object,
} from "./fixtures.ts";

const runtime = "You are an expert coding assistant operating inside pi, a coding agent harness.\n\n<tools>read</tools>\n<cwd>/actual/project</cwd>";

test("Gemini simple stream sends Antigravity layout, verbatim tools, native thinking, and never patches global fetch", async () => {
	const originalGlobalFetch = globalThis.fetch;
	const mock = capture(geminiTextResponse);
	const result = await geminiStreamSimple(geminiModel("gemini-3-flash-preview"), normalizeContext({
		systemPrompt: runtime,
		tools: [{ name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String(), offset: Type.Optional(Type.Number()) }) }],
		messages: [{ role: "user", content: "5+5", timestamp: 1 }],
	}), { apiKey: API_KEY, sessionId: SESSION_ID, reasoning: "high", maxTokens: 4096, fetch: mock.fetch }).result();
	assert.equal(globalThis.fetch, originalGlobalFetch, "globalThis.fetch must never be patched");
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.equal(result.responseId, "resp_gemini_fixture");
	assert.equal(result.usage.input, 8);
	assert.equal(result.usage.cacheRead, 4);
	assert.equal(result.usage.output, 2);

	const req = mock.requests[0];
	assert.equal(req.url, `${BASE_URL}/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse`);
	assert.equal(req.redirect, "error");
	assert.deepEqual([...req.headers.keys()].sort(), [
		"accept",
		"accept-encoding",
		"content-type",
		"user-agent",
		"x-goog-api-client",
		"x-goog-api-key",
		"x-trace-id",
	]);
	assert.equal(req.headers.get("accept"), "text/event-stream");
	assert.equal(req.headers.get("accept-encoding"), "identity");
	assert.equal(req.headers.get("content-type"), "application/json");
	assert.equal(req.headers.get("user-agent"), ANTIGRAVITY_USER_AGENT);
	assert.equal(req.headers.get("x-goog-api-client"), ANTIGRAVITY_GOOG_API_CLIENT);
	assert.equal(req.headers.get("x-goog-api-key"), API_KEY);
	assert.match(req.headers.get("x-trace-id") ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
	assert.equal(req.headers.get("x-client-name"), null);
	assert.equal(req.headers.get("x-client-version"), null);
	assert.equal(req.headers.get("x-vscode-sessionid"), null);
	assert.equal(req.headers.get("authorization"), null);

	const parts = array(object(req.body.systemInstruction).parts).map(object);
	assert.equal(parts.length, 3);
	assert.equal(parts[0].text, ANTIGRAVITY_IDENTITY);
	assert.match(String(parts[1].text), /# Runtime instructions/);
	assert.equal(parts[2].text, runtime);

	const contents = array(req.body.contents).map(object);
	assert.deepEqual(contents.map((entry) => entry.role), ["user"]);
	assert.equal(object(array(contents[0].parts)[0]).text, "5+5");

	const tools = array(req.body.tools).map(object);
	const declarations = array(tools[0].functionDeclarations).map(object);
	assert.deepEqual(declarations.map((tool) => tool.name), ["read"]);
	assert.equal(declarations[0].parametersJsonSchema, undefined, "parametersJsonSchema lowers to parameters");
	assert.equal(object(declarations[0].parameters).type, "object");
	assert.deepEqual(object(declarations[0].parameters).required, ["path"]);

	const gen = object(req.body.generationConfig);
	assert.equal(gen.maxOutputTokens, 4096);
	assert.deepEqual(gen.thinkingConfig, { includeThoughts: true, thinkingLevel: "HIGH" });
});

test("Gemini 2.5 uses native thinkingBudget while raw stream preserves explicit thinking and temperature", async () => {
	const simpleMock = capture(geminiTextResponse);
	const simpleRes = await geminiStreamSimple(geminiModel("gemini-2.5-pro"), context(), {
		apiKey: API_KEY, reasoning: "medium", fetch: simpleMock.fetch,
	}).result();
	assert.equal(simpleRes.stopReason, "stop", simpleRes.errorMessage);
	assert.deepEqual(object(simpleMock.requests[0].body.generationConfig).thinkingConfig, {
		includeThoughts: true, thinkingBudget: 8192,
	});

	const rawMock = capture(geminiTextResponse);
	const rawRes = await geminiStream(geminiModel("gemini-2.5-pro"), context(), {
		apiKey: API_KEY, temperature: 0.2, maxTokens: 1024, thinking: { enabled: true, budgetTokens: 2048 }, fetch: rawMock.fetch,
	}).result();
	assert.equal(rawRes.stopReason, "stop", rawRes.errorMessage);
	assert.deepEqual(object(rawMock.requests[0].body.generationConfig), {
		temperature: 0.2,
		maxOutputTokens: 1024,
		thinkingConfig: { includeThoughts: true, thinkingBudget: 2048 },
	});
});

test("Gemini stream preserves thinking, thoughtSignature, verbatim tool calls, and multi-turn tool roundtrip", async () => {
	const sig = "AAAA";
	const responses = [
		geminiSse([
			{
				responseId: "resp_turn_1",
				candidates: [{
					content: {
						role: "model",
						parts: [
							{ thought: true, text: "Need to read file.", thoughtSignature: sig },
							{ functionCall: { id: "call_read_1", name: "read", args: { path: "README.md" } }, thoughtSignature: sig },
						],
					},
					finishReason: "STOP",
				}],
				usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, thoughtsTokenCount: 3, totalTokenCount: 28 },
			},
		]),
		geminiTextResponse(),
	];
	const mock = capture(() => responses.shift()!);
	const model = geminiModel("gemini-3-flash-preview");
	const readTool = { name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) };

	const turn1 = await geminiStreamSimple(model, normalizeContext({
		systemPrompt: runtime,
		tools: [readTool],
		messages: [{ role: "user", content: "Read README.md", timestamp: 1 }],
	}), { apiKey: API_KEY, reasoning: "low", fetch: mock.fetch }).result();

	assert.equal(turn1.stopReason, "toolUse", turn1.errorMessage);
	assert.equal(turn1.content.length, 2);
	assert.equal(turn1.content[0].type, "thinking");
	assert.equal((turn1.content[0] as { thinkingSignature?: string }).thinkingSignature, sig);
	assert.equal(turn1.content[1].type, "toolCall");
	assert.equal((turn1.content[1] as { name: string }).name, "read");
	assert.deepEqual((turn1.content[1] as { arguments: Record<string, unknown> }).arguments, { path: "README.md" });
	assert.equal((turn1.content[1] as { thoughtSignature?: string }).thoughtSignature, sig);

	const turn2 = await geminiStreamSimple(model, normalizeContext({
		systemPrompt: runtime,
		tools: [readTool],
		messages: [
			{ role: "user", content: "Read README.md", timestamp: 1 },
			turn1,
			{ role: "toolResult", toolCallId: "call_read_1", toolName: "read", content: [{ type: "text", text: "file contents" }], isError: false, timestamp: 2 },
		],
	}), { apiKey: API_KEY, reasoning: "low", fetch: mock.fetch }).result();

	assert.equal(turn2.stopReason, "stop", turn2.errorMessage);
	const secondContents = array(mock.requests[1].body.contents).map(object);
	assert.equal(secondContents.length, 3);
	assert.equal(secondContents[1].role, "model");
	const modelParts = array(secondContents[1].parts).map(object);
	assert.ok(modelParts.some((part) => part.thought === true && part.thoughtSignature === sig));
	assert.ok(modelParts.some((part) => object(part.functionCall ?? {}).name === "read" && part.thoughtSignature === sig));
	const toolResultParts = array(secondContents[2].parts).map(object);
	assert.equal(object(toolResultParts[0].functionResponse).name, "read");
	assert.equal(object(toolResultParts[0].functionResponse).id, "call_read_1");
});

test("Gemini onPayload hook freezes protected fields and history while allowing plain user append", async () => {
	const model = geminiModel();

	// Allowed: appending a plain user text content entry
	const allowedMock = capture(geminiTextResponse);
	const allowed = await geminiStreamSimple(model, context(), {
		apiKey: API_KEY, fetch: allowedMock.fetch,
		onPayload(payload) {
			const body = object(payload);
			return { ...body, contents: [...array(body.contents), { role: "user", parts: [{ text: "appended note" }] }] };
		},
	}).result();
	assert.equal(allowed.stopReason, "stop", allowed.errorMessage);
	assert.equal(array(allowedMock.requests[0].body.contents).length, 2);

	// Rejected: tampering with systemInstruction, tools, generationConfig, history prefix, non-user append, or null return
	const mutations: ((body: Record<string, unknown>) => unknown)[] = [
		(body) => ({ ...body, systemInstruction: { parts: [{ text: "hijacked" }] } }),
		(body) => ({ ...body, tools: [{ functionDeclarations: [{ name: "injected" }] }] }),
		(body) => ({ ...body, generationConfig: { maxOutputTokens: 1 } }),
		(body) => ({ ...body, contents: [{ role: "user", parts: [{ text: "rewritten" }] }] }),
		(body) => ({ ...body, contents: [...array(body.contents), { role: "model", parts: [{ text: "forged" }] }] }),
		(body) => ({ ...body, contents: [...array(body.contents), { role: "user", parts: [{ functionCall: { name: "bad" } }] }] }),
		() => null,
	];
	for (const mutate of mutations) {
		const mock = capture(geminiTextResponse);
		const res = await geminiStreamSimple(model, context(), {
			apiKey: API_KEY, fetch: mock.fetch,
			onPayload: (payload) => mutate(object(payload)),
		}).result();
		assert.equal(res.stopReason, "error");
		assert.match(res.errorMessage ?? "", /Gemini hook/);
		assert.equal(mock.requests.length, 0);
	}
});

test("Gemini stream handles HTTP errors, streaming JSON errors, safety stop, and cancellation cleanly", async () => {
	const model = geminiModel();

	const httpErr = await geminiStreamSimple(model, context(), {
		apiKey: API_KEY,
		fetch: async () => new Response('{"error":{"code":429,"message":"rate limited"}}', { status: 429 }),
	}).result();
	assert.equal(httpErr.stopReason, "error");
	assert.match(httpErr.errorMessage ?? "", /429/);

	const streamErr = await geminiStreamSimple(model, context(), {
		apiKey: API_KEY,
		fetch: async () => geminiSse([{ error: { code: 500, status: "INTERNAL", message: "backend failure" } }]),
	}).result();
	assert.equal(streamErr.stopReason, "error");
	assert.match(streamErr.errorMessage ?? "", /backend failure/);

	const safetyStop = await geminiStreamSimple(model, context(), {
		apiKey: API_KEY,
		fetch: async () => geminiSse([{ candidates: [{ content: { role: "model", parts: [{ text: "partial" }] }, finishReason: "SAFETY" }] }]),
	}).result();
	assert.equal(safetyStop.stopReason, "error");
	assert.match(safetyStop.errorMessage ?? "", /SAFETY/);

	const controller = new AbortController();
	controller.abort();
	let calls = 0;
	const aborted = await geminiStreamSimple(model, context(), {
		apiKey: API_KEY, signal: controller.signal,
		fetch: async () => { calls++; return geminiTextResponse(); },
	}).result();
	assert.equal(aborted.stopReason, "aborted");
	assert.equal(calls, 0);
});

test("Gemini schema lowering matches Aether fabric_exec_schema, googleSearch, safetySettings removal, and Claude union/thought rules", async () => {
	const fabricSchema = {
		type: "object",
		required: ["code"],
		properties: {
			code: { type: "string", description: "TypeScript function body." },
			payloads: { type: "object", patternProperties: { "^.*$": { type: "string" } } },
			resultFormat: {
				anyOf: [
					{ type: "string", const: "auto" },
					{ type: "string", const: "yaml" },
					{ type: "string", const: "json" },
					{ type: "string", const: "text" },
				],
			},
			tokenBudget: { type: "number", minimum: 1 },
			display: {
				anyOf: [
					{ type: "object", properties: { name: { type: "string" }, description: { type: "string" } } },
					{ type: "string" },
				],
			},
		},
	};
	for (const modelId of ["gemini-4-neon", "claude-opus-4-6-thinking"]) {
		const adapter = geminiPayloadAdapter(modelId);
		const input = {
			model: modelId,
			safetySettings: [{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" }],
			contents: [
				{ role: "user", parts: [{ text: "hi" }] },
				{ role: "model", parts: [{ text: "unsigned thought", thought: true }, { text: "signed", thought: true, thoughtSignature: "sig" }, { text: "answer" }] },
			],
			tools: [
				{ google_search: {} },
				{ functionDeclarations: [{ name: "fabric_exec", parametersJsonSchema: fabricSchema }] },
			],
		};
		const once = object(adapter.prepare(input, false).finish(adapter.prepare(input, false).value));
		const twice = object(adapter.prepare(once, false).finish(adapter.prepare(once, false).value));
		assert.deepEqual(twice, once, "lowering must be idempotent");
		assert.equal(once.model, undefined);
		assert.equal(once.safetySettings, undefined);
		const tools = array(once.tools).map(object);
		assert.deepEqual(tools[0], { googleSearch: {} });
		const s = object(object(array(tools[1].functionDeclarations)[0]).parameters);
		const props = object(s.properties);
		assert.deepEqual(s.required, ["code"]);
		assert.equal(object(props.payloads).additionalProperties, undefined, "Gemini v1beta Schema rejects additionalProperties");
		assert.equal(object(props.payloads).type, "object");
		assert.match(String(object(props.payloads).description), /Additional property values: \{"type":"string"\}/);
		assert.equal(object(props.tokenBudget).minimum, 1);
		if (modelId.startsWith("claude-")) {
			assert.deepEqual(props.resultFormat, { type: "string", enum: ["auto", "json", "text", "yaml"] });
			assert.equal(object(props.display).anyOf, undefined);
			assert.match(String(object(props.display).description), /object[\s\S]*string/);
			const modelParts = array(object(array(once.contents)[1]).parts).map(object);
			assert.equal(modelParts.length, 2, "unsigned thought omitted for Claude models");
		} else {
			assert.ok(Array.isArray(object(props.resultFormat).anyOf));
			assert.ok(Array.isArray(object(props.display).anyOf));
			const modelParts = array(object(array(once.contents)[1]).parts).map(object);
			assert.equal(modelParts.length, 3, "Gemini models keep native thought parts");
		}
	}

	// Concurrent Gemini requests keep independent UUID v4 x-trace-id headers even within the same session
	const anonMock = capture(geminiTextResponse);
	const results = await Promise.all([0, 1].map(() =>
		geminiStreamSimple(geminiModel(), context(), { apiKey: API_KEY, sessionId: SESSION_ID, fetch: anonMock.fetch }).result(),
	));
	for (const r of results) assert.equal(r.stopReason, "stop", r.errorMessage);
	const traceIds = anonMock.requests.map((r) => r.headers.get("x-trace-id"));
	for (const traceId of traceIds) {
		assert.match(traceId ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
	}
	assert.equal(new Set(traceIds).size, 2);
});

test("Gemini tool schema lowering strips additionalProperties and folds nullable anyOf across Pi strict coding tools", async () => {
	const hasKey = (value: unknown, target: string): boolean => {
		if (Array.isArray(value)) return value.some((item) => hasKey(item, target));
		if (typeof value !== "object" || value === null) return false;
		if (Object.prototype.hasOwnProperty.call(value, target)) return true;
		return Object.values(value).some((child) => hasKey(child, target));
	};

	const codingTools = createCodingTools("/tmp").map((t) => ({
		name: t.name,
		description: t.description,
		parameters: t.parameters,
		constrainedSampling: t.constrainedSampling,
	}));
	const extraTool = {
		name: "kv_patch",
		description: "Patch key/value metadata",
		parameters: {
			type: "object",
			additionalProperties: true,
			properties: {
				meta: {
					type: "object",
					description: "Arbitrary tags",
					additionalProperties: { type: "string" },
				},
			},
		},
	};
	const mock = capture(geminiTextResponse);
	const res = await geminiStreamSimple(geminiModel("gemini-3-flash-preview"), normalizeContext({
		systemPrompt: runtime,
		tools: [...codingTools, extraTool as never],
		messages: [{ role: "user", content: "Inspect workspace", timestamp: 1 }],
	}), { apiKey: API_KEY, fetch: mock.fetch }).result();
	assert.equal(res.stopReason, "stop", res.errorMessage);

	const tools = mock.requests[0].body.tools;
	assert.equal(hasKey(tools, "additionalProperties"), false, "no additionalProperties key may remain anywhere in tools");
	assert.equal(hasKey(tools, "parametersJsonSchema"), false, "parametersJsonSchema lowers to parameters");

	const declarations = array(object(array(tools)[0]).functionDeclarations).map(object);
	const readDecl = declarations.find((d) => d.name === "read")!;
	const readProps = object(object(readDecl.parameters).properties);
	assert.equal(object(readProps.offset).type, "number");
	assert.equal(object(readProps.offset).nullable, true);
	assert.equal(object(readProps.offset).anyOf, undefined);

	const editDecl = declarations.find((d) => d.name === "edit")!;
	const editItem = object(object(object(object(editDecl.parameters).properties).edits).items);
	assert.equal(editItem.type, "object");
	assert.equal(editItem.additionalProperties, undefined);

	const kvDecl = declarations.find((d) => d.name === "kv_patch")!;
	const metaSchema = object(object(object(kvDecl.parameters).properties).meta);
	assert.equal(metaSchema.type, "object");
	assert.equal(metaSchema.additionalProperties, undefined);
	assert.match(String(metaSchema.description), /Arbitrary tags\nAdditional property values: \{"type":"string"\}/);
});

test("Gemini discovery parses Google native models[], nextPageToken pagination, filters non-chat, and enriches reference metadata", async () => {
	const requests: { url: string; headers: Headers }[] = [];
	const pages = [
		Response.json({
			models: [
				{
					name: "models/gemini-2.5-pro",
					displayName: "Relay Gemini 2.5 Pro",
					inputTokenLimit: 500_000,
					outputTokenLimit: 32_768,
					supportedGenerationMethods: ["generateContent", "countTokens"],
					thinking: true,
				},
				{
					name: "models/gemini-embedding-001",
					supportedGenerationMethods: ["embedContent"],
				},
				{
					name: "models/gemini-2.5-flash-image",
					supportedGenerationMethods: ["generateContent"],
				},
				{
					name: "models/imagen-3.0-generate-002",
					supportedGenerationMethods: ["predict"],
				},
			],
			nextPageToken: "page-2-token",
		}),
		Response.json({
			models: [
				{
					name: "models/gemini-future-preview",
					displayName: "Gemini Future",
					supportedGenerationMethods: ["generateContent"],
				},
				{
					name: "models/gemini-no-chat",
					supportedGenerationMethods: ["countTokens"],
				},
				{
					name: "models/claude-sonnet-4-6",
					supportedGenerationMethods: ["generateContent"],
				},
			],
		}),
	];
	const records = await fetchCatalog("gemini", {
		baseUrl: `${BASE_URL}/gateway/gemini/v1beta`,
		apiKey: API_KEY,
		headers: { "x-goog-api-client": "leaked-sdk", "x-custom": "keep" },
	}, {
		fetch: async (input, init) => {
			requests.push({ url: String(input), headers: new Headers(init?.headers) });
			return pages.shift()!;
		},
	});

	assert.equal(requests.length, 2);
	assert.equal(requests[0].url, `${BASE_URL}/gateway/gemini/v1beta/models`);
	assert.equal(requests[1].url, `${BASE_URL}/gateway/gemini/v1beta/models?pageToken=page-2-token`);
	assert.equal(requests[0].headers.get("x-goog-api-key"), API_KEY);
	assert.equal(requests[0].headers.get("authorization"), null);
	assert.equal(requests[0].headers.get("x-goog-api-client"), null);
	assert.equal(requests[0].headers.get("x-custom"), "keep");

	assert.deepEqual(records.map((r) => r.id), ["gemini-2.5-pro", "gemini-future-preview"]);
	const models = buildModels("gemini", `${BASE_URL}/gateway/gemini/v1beta`, records);
	const pro = models.find((m) => m.id === "gemini-2.5-pro")!;
	assert.equal(pro.api, "google-generative-ai");
	assert.equal(pro.provider, "chameleon-gemini");
	assert.equal(pro.contextWindow, 500_000, "API metadata wins over reference");
	assert.equal(pro.maxTokens, 32_768);
	assert.deepEqual(pro.input, ["text", "image"], "reference fills missing input capability");
	assert.equal(pro.reasoning, true);
	assert.equal(pro.cost.input, 1.25);
	assert.match(pro.name, /Relay Gemini 2\.5 Pro.*参考费用/);

	const future = models.find((m) => m.id === "gemini-future-preview")!;
	assert.equal(future.contextWindow, 32_768);
	assert.equal(future.maxTokens, 4_096);
	assert.deepEqual(future.input, ["text"]);
	assert.equal(future.reasoning, false);
	assert.match(future.name, /能力未确认.*费用未知/);

	// Pagination loop rejection
	await assert.rejects(
		fetchCatalog("gemini", { baseUrl: `${BASE_URL}/v1beta`, apiKey: API_KEY }, {
			fetch: async () => Response.json({ models: [{ name: "models/gemini-2.5-pro" }], nextPageToken: "loop" }),
		}),
		(error: unknown) => error instanceof CatalogFetchError && error.code === "invalid-pagination",
	);
});
