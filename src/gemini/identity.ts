import { randomUUID } from "node:crypto";
import type { RelayProfile } from "../relay-transport.ts";

/**
 * Pinned Google GenAI Go SDK wire identity for Gemini REST disguise.
 */
export const ANTIGRAVITY_VERSION = "1.82.0";
export const ANTIGRAVITY_USER_AGENT =
	`google-genai-sdk/${ANTIGRAVITY_VERSION} gl-go/go1.28-20261207-RC00 cl/1038649476 +747bcf6f41 X:boringcrypto,nogolistexportnewformat,noruntimecgopurego`;
export const ANTIGRAVITY_GOOG_API_CLIENT = ANTIGRAVITY_USER_AGENT;

export const ANTIGRAVITY_IDENTITY =
	"You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.";

export function antigravityUserAgent(): string {
	return ANTIGRAVITY_USER_AGENT;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate the outgoing Gemini REST JSON structure at the transport boundary
 * without injecting non-Gemini fields that strict relays reject.
 */
export function finalizeGeminiPayload(payload: unknown): Record<string, unknown> {
	if (!isRecord(payload)) {
		throw new Error("Gemini request payload cannot be safely normalized");
	}
	if (payload.contents !== undefined && !Array.isArray(payload.contents)) {
		throw new Error("Gemini request contents cannot be safely normalized");
	}
	const system = payload.systemInstruction;
	if (system !== undefined && (!isRecord(system) || !Array.isArray(system.parts))) {
		throw new Error("Gemini request systemInstruction cannot be safely normalized");
	}
	const body: Record<string, unknown> = { ...payload };
	delete body.model;
	delete body.safetySettings;
	delete body.safety_settings;
	return body;
}

/** Strip query-string API keys and beta flags without disturbing routing parameters. */
function stripUnsupportedQueryParams(url: URL): void {
	for (const name of [...url.searchParams.keys()]) {
		const lower = name.toLowerCase();
		if (lower === "key" || lower === "beta") url.searchParams.delete(name);
	}
}

/** Only the Antigravity/Gemini wire differences; shared transport owns credential safety. */
export const GEMINI_PROFILE: RelayProfile<"google-generative-ai"> = {
	provider: "chameleon-gemini",
	api: "google-generative-ai",
	auth: "x-goog-api-key",
	protectedHeaders: [
		"accept",
		"accept-encoding",
		"content-type",
		"user-agent",
		"x-goog-api-client",
		"x-trace-id",
	],
	rewriteUrl: stripUnsupportedQueryParams,
	omitHeader(name) {
		return name.startsWith("x-stainless-") || name.startsWith("anthropic-") ||
			name.startsWith("x-claude-") || name.startsWith("x-codex-") ||
			name.startsWith("x-openai-") || name === "openai-beta" ||
			name === "originator" || name === "x-app" ||
			name === "x-client-name" || name === "x-client-version" || name === "x-vscode-sessionid" ||
			name === "session-id" || name === "thread-id" || name === "x-client-request-id" ||
			name === "session_id" || name === "conversation_id" || name === "thread_id";
	},
	headers() {
		return {
			accept: "text/event-stream",
			"accept-encoding": "identity",
			"content-type": "application/json",
			"user-agent": ANTIGRAVITY_USER_AGENT,
			"x-goog-api-client": ANTIGRAVITY_GOOG_API_CLIENT,
			"x-trace-id": randomUUID(),
		};
	},
	finalizeBody: finalizeGeminiPayload,
};
