import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { PreparedPayload } from "../request-lifecycle.ts";
import { finalizeClaudePayload } from "./identity.ts";
import { resolveClaudeCachePolicy, type ClaudeCachePolicy } from "./cache-policy.ts";
import { claudeCodePrompt, SYSTEM_INSTRUCTIONS_PREFIX } from "./prompts.ts";
import { wireToolNamesDeep } from "./tools.ts";

const DEFAULT_MAX_TOKENS = 128_000;
const MAX_CACHE_CONTROL_BLOCKS = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function withoutCache(block: Record<string, unknown>): Record<string, unknown> {
	const { cache_control: _cache, ...rest } = block;
	return rest;
}

function cacheable(block: unknown): boolean {
	if (!isRecord(block)) return false;
	switch (block.type) {
		case "text": return typeof block.text === "string" && block.text.length > 0;
		case "image": return isRecord(block.source);
		case "tool_result": return typeof block.tool_use_id === "string" &&
			(typeof block.content === "string" ? block.content.length > 0 : Array.isArray(block.content) && block.content.length > 0);
		case "tool_addition":
		case "tool_removal": return isRecord(block.tool);
		default: return false;
	}
}

function isMigratedInstructionBlock(block: unknown): boolean {
	return isRecord(block) && block.type === "text" && typeof block.text === "string"
		&& block.text.startsWith(SYSTEM_INSTRUCTIONS_PREFIX);
}

function isOpus55(model: string): boolean {
	return model.includes("opus-5-5") || model.includes("opus-5.5");
}
function isSignedThinking55(model: string): boolean {
	return isOpus55(model) || model.includes("sonnet-5-5") || model.includes("sonnet-5.5");
}

function fillFixedFields(body: Record<string, unknown>, modelId: string): Record<string, unknown> {
	const lower = modelId.toLowerCase();
	const next: Record<string, unknown> = {
		...body,
		tools: body.tools ?? [],
	};
	if (next.temperature === undefined && !isOpus55(lower)) {
		next.temperature = 1;
	}
	if (next.max_tokens === undefined) {
		next.max_tokens = DEFAULT_MAX_TOKENS;
	}
	const toolsEmpty = !Array.isArray(next.tools) || next.tools.length === 0;
	if (toolsEmpty && !isSignedThinking55(lower)) {
		delete next.tool_choice;
	}
	return next;
}

type CacheSlot =
	| { kind: "tool"; index: number }
	| { kind: "message"; message: number; block: number }
	| { kind: "system"; index: number };

/**
 * Cap total cache_control breakpoints at 4 in Aether's exact drop priority:
 * tools (last first), messages (first first), system (last first).
 */
export function enforceCacheControlLimit(body: Record<string, unknown>): Record<string, unknown> {
	const hasCache = (item: unknown) => isRecord(item) && item.cache_control !== undefined && item.cache_control !== null;
	const slots: CacheSlot[] = [];
	if (Array.isArray(body.tools)) {
		for (let i = 0; i < body.tools.length; i++) {
			if (hasCache(body.tools[i])) slots.push({ kind: "tool", index: i });
		}
	}
	if (Array.isArray(body.messages)) {
		for (let m = 0; m < body.messages.length; m++) {
			const message = body.messages[m];
			if (!isRecord(message) || !Array.isArray(message.content)) continue;
			for (let b = 0; b < message.content.length; b++) {
				if (hasCache(message.content[b])) slots.push({ kind: "message", message: m, block: b });
			}
		}
	}
	if (Array.isArray(body.system)) {
		for (let i = 0; i < body.system.length; i++) {
			if (hasCache(body.system[i])) slots.push({ kind: "system", index: i });
		}
	}
	if (slots.length <= MAX_CACHE_CONTROL_BLOCKS) return body;

	const dropCount = slots.length - MAX_CACHE_CONTROL_BLOCKS;
	const order: CacheSlot[] = [
		...slots.filter((slot) => slot.kind === "tool").reverse(),
		...slots.filter((slot) => slot.kind === "message"),
		...slots.filter((slot) => slot.kind === "system").reverse(),
	];
	const dropTools = new Set<number>();
	const dropMessages = new Set<string>();
	const dropSystem = new Set<number>();
	for (const slot of order.slice(0, dropCount)) {
		if (slot.kind === "tool") dropTools.add(slot.index);
		else if (slot.kind === "message") dropMessages.add(`${slot.message}:${slot.block}`);
		else dropSystem.add(slot.index);
	}
	const next: Record<string, unknown> = { ...body };
	if (Array.isArray(body.tools) && dropTools.size > 0) {
		next.tools = body.tools.map((tool, i) => dropTools.has(i) && isRecord(tool) ? withoutCache(tool) : tool);
	}
	if (Array.isArray(body.messages) && dropMessages.size > 0) {
		next.messages = body.messages.map((message, m) => {
			if (!isRecord(message) || !Array.isArray(message.content)) return message;
			return {
				...message,
				content: message.content.map((block, b) => dropMessages.has(`${m}:${b}`) && isRecord(block) ? withoutCache(block) : block),
			};
		});
	}
	if (Array.isArray(body.system) && dropSystem.size > 0) {
		next.system = body.system.map((block, i) => dropSystem.has(i) && isRecord(block) ? withoutCache(block) : block);
	}
	return next;
}

/**
 * Align cache_control markers with Aether mimicry + Pi cacheRetention policy:
 * - system[0] (billing) and system[1] (identity): never cached
 * - system[2] (expansion): cached with ephemeral ttl (5m for short, 1h for long)
 * - final tool (when tool caching enabled): cached
 * - migrated [System Instructions] block & last eligible block in final user message: cached
 * - capped at 4 total breakpoints via `enforceCacheControlLimit`.
 */
function alignCacheBreakpoints(value: unknown, policy: ClaudeCachePolicy): unknown {
	if (!isRecord(value)) return value;
	const body = withoutCache(value);
	const systemControl = policy.control
		? { type: "ephemeral" as const, ttl: policy.control.ttl ?? ("5m" as const) }
		: undefined;
	if (Array.isArray(value.system)) {
		body.system = value.system.map((block, index) => isRecord(block)
			? { ...withoutCache(block), ...(systemControl && index >= 2 && cacheable(block) ? { cache_control: { ...systemControl } } : {}) }
			: block);
	}
	if (Array.isArray(value.tools)) {
		body.tools = value.tools.map((tool, index, all) => isRecord(tool)
			? { ...withoutCache(tool), ...(policy.control && policy.tools && index === all.length - 1 ? { cache_control: { ...policy.control } } : {}) }
			: tool);
	}
	if (Array.isArray(value.messages)) {
		const lastUser = value.messages.findLastIndex((message) => isRecord(message) && message.role === "user");
		body.messages = value.messages.map((message, index) => {
			if (!isRecord(message)) return message;
			let content = message.content;
			if (policy.control && typeof content === "string" && index === lastUser && content.length > 0) {
				content = [{ type: "text", text: content, cache_control: { ...policy.control } }];
			} else if (Array.isArray(content)) {
				const lastEligible = content.findLastIndex(cacheable);
				const isMigratedPreface = index === 0 && message.role === "user" && content.length === 1 && isMigratedInstructionBlock(content[0]);
				content = content.map((block, blockIndex) => isRecord(block)
					? {
						...withoutCache(block),
						...(policy.control && ((index === lastUser && blockIndex === lastEligible) || (isMigratedPreface && blockIndex === 0))
							? { cache_control: { ...policy.control } }
							: {}),
					}
					: block);
			}
			return { ...message, content };
		});
	}
	return enforceCacheControlLimit(body);
}

function compatiblePayload(payload: unknown, sessionId: string, modelId: string): { payload: unknown; fromWire: ReadonlyMap<string, string> } {
	if (!isRecord(payload)) return { payload, fromWire: new Map() };
	const resolvedModel = typeof payload.model === "string" ? payload.model : modelId;
	const { system, messages } = claudeCodePrompt({ ...payload, model: resolvedModel });
	const fromWire = new Map<string, string>();
	const filled = fillFixedFields({
		...payload,
		system,
		messages,
	}, resolvedModel);
	const wired = wireToolNamesDeep(filled, fromWire);
	return { payload: finalizeClaudePayload(wired, sessionId), fromWire };
}

const NO_CACHE: ClaudeCachePolicy = { retention: "none", control: undefined, tools: false };

/** Freeze only protocol fields owned by compatibility; opaque data remains exact. */
function protectedView(payload: unknown): Record<string, unknown> {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) throw new Error("Claude hook returned an invalid payload");
	return alignCacheBreakpoints(payload, NO_CACHE) as Record<string, unknown>;
}
function validateHook(before: Record<string, unknown>, after: unknown): void {
	const value = protectedView(after);
	for (const field of ["model", "system", "tools", "tool_choice", "permissions", "thinking", "output_config", "context_management"]) {
		if (!isDeepStrictEqual(value[field], before[field])) throw new Error("Claude hook changed a protected payload field");
	}
	const original = before.messages as unknown[];
	const messages = value.messages as unknown[];
	if (messages.length < original.length || !isDeepStrictEqual(messages.slice(0, original.length), original)) {
		throw new Error("Claude hook changed protected conversation content");
	}
	for (const message of messages.slice(original.length)) {
		if (!isRecord(message) || message.role !== "user" || Object.keys(message).some((key) => !["role", "content"].includes(key))) {
			throw new Error("Claude hook appended protected conversation content");
		}
		if (typeof message.content === "string") continue;
		if (!Array.isArray(message.content) || message.content.some((block) => !isRecord(block) ||
			(block.type !== "text" && block.type !== "image") ||
			Object.keys(block).some((key) => !(block.type === "text" ? ["type", "text"] : ["type", "source"]).includes(key)))) {
			throw new Error("Claude hook appended protected protocol content");
		}
	}
}

/** Per-request wire adaptation and tool-name restoration state, not session state. */
export function claudePayloadAdapter(sessionId: string, policy?: ClaudeCachePolicy) {
	let names: ReadonlyMap<string, string> = new Map();
	return {
		fromWire: () => names,
		prepare(payload: unknown, model: Model<Api>, hasHook: boolean): PreparedPayload {
			const nativeParams = payload as Record<string, unknown>;
			const betas = Array.isArray(nativeParams?.betas) ? [...nativeParams.betas] : undefined;
			const adapted = compatiblePayload(payload, sessionId, model.id);
			names = adapted.fromWire;
			const effective = policy ?? resolveClaudeCachePolicy({}, model);
			const prepared = alignCacheBreakpoints(adapted.payload, effective);
			const snapshot = hasHook ? structuredClone(protectedView(prepared)) : undefined;
			return {
				value: prepared,
				finish(candidate) {
					if (snapshot) validateHook(snapshot, candidate);
					const result = finalizeClaudePayload(alignCacheBreakpoints(candidate, effective), sessionId);
					if (!isRecord(result)) return result;
					const protectedPayload = { ...result };
					if (betas === undefined) delete protectedPayload.betas;
					else protectedPayload.betas = betas;
					return protectedPayload;
				},
			};
		},
	};
}
