// /compat is explicitly supported by the real Pi extension loader.
import { randomUUID } from "node:crypto";
import {
	calculateCost,
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type GoogleOptions,
	type JsonObject,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type StreamOptions,
	type TextContent,
	type ThinkingContent,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/compat";
import { adaptedStream, type AdapterOptions, type ReadyRequest } from "../request-lifecycle.ts";
import { prepareRelayRequest } from "../relay-transport.ts";
import { GEMINI_PROFILE } from "./identity.ts";
import { geminiPayloadAdapter, toGeminiRestBody } from "./payload.ts";

const native = googleGenerativeAIApi();
let toolCallCounter = 0;

function geminiModelPath(modelId: string): string {
	if (!modelId || typeof modelId !== "string" ||
		modelId.includes("..") || modelId.includes("?") || modelId.includes("&") ||
		modelId.includes("#") || /[\u0000-\u0020\u007f]/.test(modelId)) {
		throw new Error("Invalid Gemini model identifier");
	}
	if (modelId.startsWith("models/") || modelId.startsWith("tunedModels/")) {
		return modelId;
	}
	return `models/${modelId}`;
}

function buildStreamUrl(baseUrl: string, modelId: string): string {
	const url = new URL(baseUrl);
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/${geminiModelPath(modelId)}:streamGenerateContent`;
	url.searchParams.set("alt", "sse");
	return url.toString();
}

function mapFinishReason(reason: string): StopReason {
	switch (reason) {
		case "STOP": return "stop";
		case "MAX_TOKENS": return "length";
		default: return "error";
	}
}

function retainThoughtSignature(existing: string | undefined, incoming: unknown): string | undefined {
	return typeof incoming === "string" && incoming.length > 0 ? incoming : existing;
}

interface GeminiPart {
	text?: string;
	thought?: boolean;
	thoughtSignature?: string;
	functionCall?: { id?: string; name?: string; args?: JsonObject };
}
interface GeminiCandidate {
	content?: { parts?: GeminiPart[] };
	finishReason?: string;
}
interface GeminiUsageMetadata {
	promptTokenCount?: number;
	cachedContentTokenCount?: number;
	candidatesTokenCount?: number;
	thoughtsTokenCount?: number;
	totalTokenCount?: number;
}
interface GeminiChunk {
	responseId?: string;
	candidates?: GeminiCandidate[];
	usageMetadata?: GeminiUsageMetadata;
	error?: { code?: number; status?: string; message?: string };
}

/**
 * Capture the exact GenerateContentParameters built by Pi 1.5.0's native
 * `google-generative-ai` adapter (message conversion, thought signatures,
 * tool schemas, strict mode, thinkingConfig/budgets) without invoking
 * `@google/genai`'s global fetch or exposing real credentials.
 */
async function captureNativeParams(
	delegate: (model: Model<"google-generative-ai">, context: TranscriptContext, options?: StreamOptions) => AssistantMessageEventStream,
	model: Model<"google-generative-ai">,
	context: TranscriptContext,
	options?: StreamOptions,
): Promise<Record<string, unknown>> {
	const CAPTURED = Symbol("chameleon.gemini.native.params");
	let captured: Record<string, unknown> | undefined;
	const probe = delegate(model, context, {
		...options,
		apiKey: "chameleon-native-serializer",
		headers: undefined,
		fetch: undefined,
		onPayload(params) {
			captured = params as Record<string, unknown>;
			throw CAPTURED;
		},
	});
	const outcome = await probe.result();
	if (captured !== undefined) return captured;
	throw new Error(outcome.errorMessage || "Failed to serialize Google Generative AI request");
}

function findSseDelimiter(buffer: string): { index: number; length: number } {
	let bestIndex = -1;
	let bestLength = 0;
	for (const delimiter of ["\n\n", "\r\n\r\n", "\r\r"]) {
		const index = buffer.indexOf(delimiter);
		if (index !== -1 && (bestIndex === -1 || index < bestIndex)) {
			bestIndex = index;
			bestLength = delimiter.length;
		}
	}
	return { index: bestIndex, length: bestLength };
}

function parseSseData(frame: string): string | undefined {
	const lines = frame.split(/\r\n|\n|\r/);
	const dataLines: string[] = [];
	for (const line of lines) {
		if (line.startsWith("data:")) {
			const payload = line.slice("data:".length);
			dataLines.push(payload.startsWith(" ") ? payload.slice(1) : payload);
		}
	}
	if (dataLines.length === 0) return undefined;
	const joined = dataLines.join("\n").trim();
	if (!joined || joined === "[DONE]") return undefined;
	return joined;
}

function createRequestSignal(caller: AbortSignal | undefined, timeoutMs: number | undefined): {
	signal: AbortSignal | undefined;
	dispose(): void;
} {
	if (!caller && !(timeoutMs && timeoutMs > 0)) {
		return { signal: undefined, dispose() {} };
	}
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	if (timeoutMs && timeoutMs > 0) {
		timer = setTimeout(() => controller.abort(new Error("Request timed out")), timeoutMs);
		timer.unref?.();
	}
	const onAbort = () => controller.abort(caller?.reason ?? new Error("Request was aborted"));
	if (caller) {
		if (caller.aborted) onAbort();
		else caller.addEventListener("abort", onAbort, { once: true });
	}
	return {
		signal: controller.signal,
		dispose() {
			if (timer !== undefined) clearTimeout(timer);
			caller?.removeEventListener("abort", onAbort);
		},
	};
}

/**
 * Controlled-fetch Gemini REST delegate: uses Pi 1.5.0's native serializer
 * for request parameters, runs `options.onPayload` once on the wire REST body,
 * dispatches via `options.fetch` (never patching `globalThis.fetch`), and emits
 * Pi-native stream events.
 */
function geminiRestDelegate(
	nativeEntry: (model: Model<"google-generative-ai">, context: TranscriptContext, options?: StreamOptions) => AssistantMessageEventStream,
) {
	return (
		model: Model<"google-generative-ai">,
		context: TranscriptContext,
		options?: StreamOptions,
	): AssistantMessageEventStream => {
		const out = createAssistantMessageEventStream();
		void (async () => {
			const output: AssistantMessage = {
				role: "assistant",
				content: [],
				api: "google-generative-ai",
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "pending",
				timestamp: Date.now(),
			};
			const attempt = createRequestSignal(options?.signal, options?.timeoutMs);
			try {
				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}
				const nativeParams = await captureNativeParams(nativeEntry, model, context, options);
				let wireBody: unknown = toGeminiRestBody(nativeParams);
				const next = await options?.onPayload?.(wireBody, model);
				if (next !== undefined) wireBody = next;
				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}
				const url = buildStreamUrl(model.baseUrl, model.id);
				const transport = options?.fetch ?? globalThis.fetch;
				const headers = new Headers();
				for (const [name, value] of Object.entries(options?.headers ?? {})) {
					if (value !== null) headers.set(name, value);
				}
				const response = await transport(url, {
					method: "POST",
					headers,
					body: JSON.stringify(wireBody),
					signal: attempt.signal,
				});
				await options?.onResponse?.({
					status: response.status,
					headers: Object.fromEntries(response.headers.entries()),
				}, model);
				if (!response.ok) {
					const detail = (await response.text().catch(() => "")).trim().slice(0, 512);
					throw new Error(detail ? `Google Generative AI HTTP ${response.status}: ${detail}` : `Google Generative AI HTTP ${response.status}`);
				}
				const reader = response.body?.getReader();
				if (!reader) {
					throw new Error("Response body is empty");
				}

				out.push({ type: "start", partial: output });
				let currentBlock: TextContent | ThinkingContent | null = null;
				const blocks = output.content;
				const blockIndex = () => blocks.length - 1;

				const closeBlock = () => {
					if (!currentBlock) return;
					if (currentBlock.type === "text") {
						out.push({ type: "text_end", contentIndex: blockIndex(), content: currentBlock.text, partial: output });
					} else {
						out.push({ type: "thinking_end", contentIndex: blockIndex(), content: currentBlock.thinking, partial: output });
					}
					currentBlock = null;
				};

				const processChunk = async (rawJson: string) => {
					const chunk = JSON.parse(rawJson) as GeminiChunk;
					if (chunk.error) {
						const code = chunk.error.code;
						const status = chunk.error.status ?? "ERROR";
						const message = chunk.error.message ?? JSON.stringify(chunk.error);
						throw new Error(`Google stream error (${code ?? status}): ${message}`);
					}
					await options?.onProviderStreamEvent?.(chunk, model);
					output.responseId ||= chunk.responseId;
					const candidate = chunk.candidates?.[0];
					if (candidate?.content?.parts) {
						for (const part of candidate.content.parts) {
							if (part.text !== undefined) {
								const isThinking = part.thought === true;
								if (!currentBlock ||
									(isThinking && currentBlock.type !== "thinking") ||
									(!isThinking && currentBlock.type !== "text")) {
									closeBlock();
									if (isThinking) {
										currentBlock = { type: "thinking", thinking: "", thinkingSignature: undefined };
										output.content.push(currentBlock);
										out.push({ type: "thinking_start", contentIndex: blockIndex(), partial: output });
									} else {
										currentBlock = { type: "text", text: "" };
										output.content.push(currentBlock);
										out.push({ type: "text_start", contentIndex: blockIndex(), partial: output });
									}
								}
								if (currentBlock.type === "thinking") {
									currentBlock.thinking += part.text;
									currentBlock.thinkingSignature = retainThoughtSignature(currentBlock.thinkingSignature, part.thoughtSignature);
									out.push({ type: "thinking_delta", contentIndex: blockIndex(), delta: part.text, partial: output });
								} else {
									currentBlock.text += part.text;
									currentBlock.textSignature = retainThoughtSignature(currentBlock.textSignature, part.thoughtSignature);
									out.push({ type: "text_delta", contentIndex: blockIndex(), delta: part.text, partial: output });
								}
							}
							if (part.functionCall) {
								closeBlock();
								const providedId = part.functionCall.id;
								const needsNewId = !providedId || output.content.some((block) => block.type === "toolCall" && block.id === providedId);
								const toolCallId = needsNewId
									? `${part.functionCall.name}_${Date.now()}_${++toolCallCounter}`
									: providedId;
								const toolCall: ToolCall = {
									type: "toolCall",
									id: toolCallId,
									name: part.functionCall.name || "",
									arguments: part.functionCall.args ?? {},
									...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
								};
								output.content.push(toolCall);
								out.push({ type: "toolcall_start", contentIndex: blockIndex(), partial: output });
								out.push({ type: "toolcall_delta", contentIndex: blockIndex(), delta: JSON.stringify(toolCall.arguments), partial: output });
								out.push({ type: "toolcall_end", contentIndex: blockIndex(), toolCall, partial: output });
							}
						}
					}
					if (candidate?.finishReason) {
						output.rawStopReason = candidate.finishReason;
						output.stopReason = mapFinishReason(candidate.finishReason);
						if (output.content.some((block) => block.type === "toolCall") && output.stopReason === "stop") {
							output.stopReason = "toolUse";
						}
					}
					if (chunk.usageMetadata) {
						output.usage = {
							input: (chunk.usageMetadata.promptTokenCount || 0) - (chunk.usageMetadata.cachedContentTokenCount || 0),
							output: (chunk.usageMetadata.candidatesTokenCount || 0) + (chunk.usageMetadata.thoughtsTokenCount || 0),
							cacheRead: chunk.usageMetadata.cachedContentTokenCount || 0,
							cacheWrite: 0,
							reasoning: chunk.usageMetadata.thoughtsTokenCount || 0,
							totalTokens: chunk.usageMetadata.totalTokenCount || 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						};
						calculateCost(model, output.usage);
					}
				};

				const decoder = new TextDecoder("utf-8");
				let buffer = "";
				try {
					while (true) {
						const { done, value } = await reader.read();
						if (done) {
							buffer += decoder.decode();
							if (buffer.trim().length > 0) {
								const trailing = parseSseData(buffer);
								if (trailing !== undefined) {
									await processChunk(trailing);
								} else {
									let rawError: GeminiChunk | undefined;
									try { rawError = JSON.parse(buffer.trim()) as GeminiChunk; } catch { rawError = undefined; }
									if (rawError?.error) {
										await processChunk(buffer.trim());
									} else {
										throw new Error("Incomplete SSE segment at end of Google stream");
									}
								}
							}
							break;
						}
						const chunkText = decoder.decode(value, { stream: true });
						buffer += chunkText;
						while (true) {
							const { index, length } = findSseDelimiter(buffer);
							if (index === -1) break;
							const frame = buffer.slice(0, index);
							buffer = buffer.slice(index + length);
							const data = parseSseData(frame);
							if (data !== undefined) {
								await processChunk(data);
							}
						}
					}
				} finally {
					reader.releaseLock();
				}

				closeBlock();
				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}
				if (output.stopReason === "pending") {
					throw new Error("Google stream ended without a finish reason");
				}
				if (output.stopReason === "aborted" || output.stopReason === "error") {
					const errorMessage = output.rawStopReason
						? `Provider stopped with: ${output.rawStopReason}`
						: "An unknown error occurred";
					throw new Error(errorMessage);
				}
				out.push({ type: "done", reason: output.stopReason, message: output });
				out.end();
			} catch (error) {
				output.stopReason = options?.signal?.aborted ? "aborted" : "error";
				output.errorMessage = error instanceof Error ? error.message : String(error);
				out.push({ type: "error", reason: output.stopReason, error: output });
				out.end();
			} finally {
				attempt.dispose();
			}
		})();
		return out;
	};
}

const controlledStream = geminiRestDelegate(native.stream);
const controlledStreamSimple = geminiRestDelegate(native.streamSimple);

function geminiRequest(model: Model<Api>, options?: AdapterOptions): ReadyRequest<"google-generative-ai"> {
	const requestOptions = options?.sessionId === undefined
		? { ...options, sessionId: randomUUID() }
		: options;
	const request = prepareRelayRequest(GEMINI_PROFILE, model, requestOptions);
	const payload = geminiPayloadAdapter(request.model.id);
	return {
		...request,
		prepare: (value, _nativeModel, hasHook) => payload.prepare(value, hasHook()),
	};
}

/** Preserve both Pi stream contracts with Antigravity disguise over controlled REST fetch. */
export function geminiStream(model: Model<Api>, context: TranscriptContext, options?: GoogleOptions) {
	return adaptedStream(geminiRequest, controlledStream, model, context, options);
}
export function geminiStreamSimple(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
	return adaptedStream(geminiRequest, controlledStreamSimple, model, context, options);
}
