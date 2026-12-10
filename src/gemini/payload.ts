import { isDeepStrictEqual } from "node:util";
import type { PreparedPayload } from "../request-lifecycle.ts";
import { finalizeGeminiPayload } from "./identity.ts";
import { antigravityPrompt } from "./prompts.ts";
import { normalizeAntigravityClaudeThoughtHistory, normalizeAntigravityTools } from "./schema.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const GENERATION_CONFIG_KEYS = [
	"temperature",
	"topP",
	"topK",
	"candidateCount",
	"maxOutputTokens",
	"stopSequences",
	"responseLogprobs",
	"logprobs",
	"presencePenalty",
	"frequencyPenalty",
	"seed",
	"responseMimeType",
	"responseSchema",
	"responseJsonSchema",
	"responseModalities",
	"mediaResolution",
	"speechConfig",
	"thinkingConfig",
	"audioTranscriptionConfig",
	"imageConfig",
	"enableEnhancedCivicAnswers",
] as const;

const TOP_LEVEL_CONFIG_KEYS = [
	"tools",
	"toolConfig",
	"cachedContent",
	"serviceTier",
] as const;

/**
 * Convert Pi's native `@google/genai` GenerateContentParameters (`{ model, contents, config }`)
 * into the standard Google Generative AI REST request body, or pass through an already-REST body.
 */
export function toGeminiRestBody(payload: unknown): Record<string, unknown> {
	if (!isRecord(payload)) {
		throw new Error("Gemini request payload must be an object");
	}
	if (!Array.isArray(payload.contents)) {
		throw new Error("Gemini request contents must be an array");
	}
	// Already a REST body when no SDK `config` wrapper is present.
	if (!isRecord(payload.config)) {
		const { model: _model, ...rest } = payload;
		return {
			...rest,
			contents: payload.contents,
		};
	}
	const config = payload.config;
	const body: Record<string, unknown> = {
		contents: payload.contents,
	};
	if (config.systemInstruction !== undefined) {
		body.systemInstruction = config.systemInstruction;
	}
	for (const key of TOP_LEVEL_CONFIG_KEYS) {
		if (config[key] !== undefined && config[key] !== null) {
			body[key] = config[key];
		}
	}
	const generationConfig: Record<string, unknown> = {};
	for (const key of GENERATION_CONFIG_KEYS) {
		if (config[key] !== undefined && config[key] !== null) {
			generationConfig[key] = config[key];
		}
	}
	if (Object.keys(generationConfig).length > 0) {
		body.generationConfig = generationConfig;
	}
	return body;
}

const PROTECTED_FIELDS = [
	"systemInstruction",
	"tools",
	"toolConfig",
	"generationConfig",
	"cachedContent",
	"serviceTier",
] as const;

function protectedView(payload: unknown): Record<string, unknown> {
	if (!isRecord(payload) || !Array.isArray(payload.contents)) {
		throw new Error("Gemini hook returned an invalid payload");
	}
	return payload;
}

function isPlainUserPart(part: unknown): boolean {
	if (!isRecord(part)) return false;
	const keys = Object.keys(part);
	if (keys.length !== 1) return false;
	if (keys[0] === "text") return typeof part.text === "string";
	if (keys[0] === "inlineData") {
		return isRecord(part.inlineData) &&
			typeof part.inlineData.mimeType === "string" &&
			typeof part.inlineData.data === "string" &&
			Object.keys(part.inlineData).every((key) => key === "mimeType" || key === "data");
	}
	return false;
}

/** Freeze protected protocol fields and existing conversation prefix across caller hooks. */
function validateHook(before: Record<string, unknown>, after: unknown): void {
	const value = protectedView(after);
	for (const field of PROTECTED_FIELDS) {
		if (!isDeepStrictEqual(value[field], before[field])) {
			throw new Error("Gemini hook changed a protected payload field");
		}
	}
	const original = before.contents as unknown[];
	const contents = value.contents as unknown[];
	if (contents.length < original.length || !isDeepStrictEqual(contents.slice(0, original.length), original)) {
		throw new Error("Gemini hook changed protected conversation content");
	}
	for (const entry of contents.slice(original.length)) {
		if (!isRecord(entry) || entry.role !== "user" ||
			Object.keys(entry).some((key) => key !== "role" && key !== "parts") ||
			!Array.isArray(entry.parts) || entry.parts.length === 0 ||
			entry.parts.some((part) => !isPlainUserPart(part))) {
			throw new Error("Gemini hook appended protected conversation content");
		}
	}
}

/** Per-request Gemini REST wire adaptation and caller-hook protection. */
export function geminiPayloadAdapter(modelId = "") {
	return {
		prepare(payload: unknown, hasHook: boolean): PreparedPayload {
			const rest = toGeminiRestBody(payload);
			const contents = normalizeAntigravityClaudeThoughtHistory(rest.contents as unknown[], modelId);
			const tools = rest.tools !== undefined ? normalizeAntigravityTools(rest.tools, modelId) : undefined;
			const prepared = finalizeGeminiPayload({
				...rest,
				contents,
				...(tools !== undefined ? { tools } : {}),
				systemInstruction: antigravityPrompt(rest.systemInstruction),
			});
			const snapshot = hasHook ? structuredClone(protectedView(prepared)) : undefined;
			return {
				value: prepared,
				finish(candidate) {
					if (snapshot) validateHook(snapshot, candidate);
					return finalizeGeminiPayload(candidate);
				},
			};
		},
	};
}
