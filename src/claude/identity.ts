import { DEVICE_ID } from "../identity.ts";
import type { RelayProfile } from "../relay-transport.ts";

/**
 * Pinned Claude Code transport identity profile (2026-04), aligned with Aether's
 * `crates/aether-provider/transport/src/claude_code/{profile.rs,request.rs}`.
 */
export const CLAUDE_CODE_VERSION = "2.1.284";
export const CLAUDE_CODE_USER_AGENT = `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`;
export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
export const CLAUDE_CODE_CONTEXT_MANAGEMENT_BETA = "context-management-2025-06-27";
export const EPHEMERAL = { type: "ephemeral" } as const;

const CONTEXT_1M_BETA = "context-1m-2025-08-07";
const DUMMY_THINKING_SIGNATURE = "skip_thought_signature_validator";

export const CLAUDE_CODE_REQUIRED_BETAS = [
	"claude-code-20250219",
	"oauth-2025-04-20",
	"interleaved-thinking-2025-05-14",
	"prompt-caching-scope-2026-01-05",
	"effort-2025-11-24",
	CLAUDE_CODE_CONTEXT_MANAGEMENT_BETA,
	"extended-cache-ttl-2025-04-11",
] as const;

export const CLAUDE_CODE_FIXED_HEADERS = {
	"anthropic-version": "2023-06-01",
	"anthropic-dangerous-direct-browser-access": "true",
	"x-app": "cli",
	"x-stainless-lang": "js",
	"x-stainless-package-version": "0.112.1",
	"x-stainless-os": "Linux",
	"x-stainless-arch": "arm64",
	"x-stainless-runtime": "node",
	"x-stainless-runtime-version": "v26.3.0",
	"x-stainless-retry-count": "0",
	"x-stainless-timeout": "600",
	"x-stainless-helper-method": "stream",
	"accept-encoding": "identity",
} as const;

/** Native serializer profile matching Pi's Anthropic wire boundary. */
export const CLAUDE_SERIALIZER_COMPAT = {
	supportsMidConvoSystemMessages: true,
	supportsMidConvoToolChanges: false,
	supportsStrictTools: false,
	supportsEagerToolInputStreaming: false,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isThinkingEnabled(body: Record<string, unknown>): boolean {
	if (!isRecord(body.thinking) || typeof body.thinking.type !== "string") return false;
	const kind = body.thinking.type.trim().toLowerCase();
	return kind === "enabled" || kind === "adaptive";
}

function synchronizeBillingHeaderVersion(system: unknown, cliVersion: string): unknown {
	if (!Array.isArray(system)) return system;
	return system.map((block) => {
		if (!isRecord(block) || typeof block.text !== "string") return block;
		if (!block.text.startsWith("x-anthropic-billing-header")) return block;
		const updated = block.text.replace(/cc_version=\d+\.\d+\.\d+/g, `cc_version=${cliVersion}`);
		return updated === block.text ? block : { ...block, text: updated };
	});
}

function keepClaudeCodeBlock(block: Record<string, unknown>, role: string, thinkingEnabled: boolean): boolean {
	const blockType = typeof block.type === "string" ? block.type.trim() : "";
	if (blockType === "thinking" || blockType === "redacted_thinking") {
		const signature = typeof block.signature === "string" ? block.signature.trim() : "";
		return thinkingEnabled
			&& role.toLowerCase() === "assistant"
			&& signature.length > 0
			&& signature !== DUMMY_THINKING_SIGNATURE;
	}
	if (blockType.length === 0 && Object.prototype.hasOwnProperty.call(block, "thinking")) {
		return false;
	}
	return true;
}

function sanitizeThinkingBlocks(messages: unknown, thinkingEnabled: boolean): unknown {
	if (!Array.isArray(messages)) return messages;
	return messages.map((message) => {
		if (!isRecord(message) || !Array.isArray(message.content)) return message;
		const role = typeof message.role === "string" ? message.role.trim() : "";
		let changed = false;
		const filtered: unknown[] = [];
		for (const block of message.content) {
			if (!isRecord(block) || keepClaudeCodeBlock(block, role, thinkingEnabled)) {
				filtered.push(block);
			} else {
				changed = true;
			}
		}
		return changed ? { ...message, content: filtered } : message;
	});
}

/**
 * Reconcile Claude Code body identity, billing version, context_management gate,
 * and thinking block hygiene at both pre-hook and terminal fetch boundaries.
 */
export function finalizeClaudePayload(payload: unknown, sessionId: string): unknown {
	if (!isRecord(payload)) {
		throw new Error("Claude request metadata cannot be safely normalized");
	}
	const rawMetadata = payload.metadata;
	if (rawMetadata !== undefined && !isRecord(rawMetadata)) {
		throw new Error("Claude request metadata cannot be safely normalized");
	}
	const metadata = (rawMetadata ?? {}) as Record<string, unknown>;
	let userId: Record<string, unknown> = {};
	if (metadata.user_id !== undefined) {
		try {
			const parsed = typeof metadata.user_id === "string" ? JSON.parse(metadata.user_id) : metadata.user_id;
			if (!isRecord(parsed)) throw new Error();
			userId = parsed;
		} catch {
			throw new Error("Claude request metadata.user_id cannot be safely normalized");
		}
	}

	const thinkingEnabled = isThinkingEnabled(payload);
	const body: Record<string, unknown> = {
		...payload,
		...(payload.system !== undefined ? { system: synchronizeBillingHeaderVersion(payload.system, CLAUDE_CODE_VERSION) } : {}),
		...(payload.messages !== undefined ? { messages: sanitizeThinkingBlocks(payload.messages, thinkingEnabled) } : {}),
	};
	if (thinkingEnabled && body.context_management === undefined) {
		body.context_management = {
			edits: [{ type: "clear_thinking_20251015", keep: "all" }],
		};
	}

	// Preserve CLI key order: device_id, account_uuid, session_id, followed by any caller extras.
	const { device_id: _d, account_uuid: _a, session_id: _s, ...extras } = userId;
	body.metadata = {
		...metadata,
		user_id: JSON.stringify({
			device_id: DEVICE_ID,
			account_uuid: "",
			session_id: sessionId,
			...extras,
		}),
	};
	return body;
}

export function mergeClaudeCodeBetas(incoming: string | null | undefined): string {
	const seen = new Set<string>();
	const merged: string[] = [];
	const append = (token: string) => {
		const trimmed = token.trim();
		if (!trimmed) return;
		const key = trimmed.toLowerCase();
		if (!seen.has(key)) {
			seen.add(key);
			merged.push(trimmed);
		}
	};
	for (const token of CLAUDE_CODE_REQUIRED_BETAS) append(token);
	if (typeof incoming === "string") {
		for (const token of incoming.split(",")) append(token);
	}
	append(CONTEXT_1M_BETA);
	return merged.join(",");
}

function finalizeClaudeHeaders(headers: Record<string, string | null>): void {
	headers["anthropic-beta"] = mergeClaudeCodeBetas(headers["anthropic-beta"]);
	if (!headers.accept) {
		headers.accept = "application/json";
	}
}

/** Only the Claude wire differences; shared transport owns credential safety. */
export const CLAUDE_PROFILE: RelayProfile<"anthropic-messages"> = {
	provider: "chameleon-claude",
	api: "anthropic-messages",
	auth: "x-api-key",
	protectedHeaders: [
		"anthropic-beta",
		"anthropic-version",
		"anthropic-dangerous-direct-browser-access",
		"user-agent",
		"x-app",
		"x-claude-code-session-id",
		"x-stainless-lang",
		"x-stainless-package-version",
		"x-stainless-os",
		"x-stainless-arch",
		"x-stainless-runtime",
		"x-stainless-runtime-version",
		"x-stainless-retry-count",
		"x-stainless-timeout",
		"x-stainless-helper-method",
		"accept-encoding",
	],
	headers(sessionId) {
		return {
			...CLAUDE_CODE_FIXED_HEADERS,
			"user-agent": CLAUDE_CODE_USER_AGENT,
			"x-claude-code-session-id": sessionId,
		};
	},
	finalizeHeaders: finalizeClaudeHeaders,
	finalizeBody: finalizeClaudePayload,
};
