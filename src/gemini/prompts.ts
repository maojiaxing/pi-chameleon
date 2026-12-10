import { ANTIGRAVITY_IDENTITY } from "./identity.ts";

interface GeminiTextPart {
	text: string;
}

export interface GeminiSystemInstruction {
	parts: GeminiTextPart[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Generic agentic coding core guidance mirroring the Claude disguise boundary:
 * never fabricates machine-specific environment, memory, skill/tool inventories,
 * or synthetic conversation turns; real Pi instructions stay verbatim below.
 */
const ANTIGRAVITY_CORE_PROMPT = `You are an agentic coding assistant collaborating with the user toward their goals, exercising sound engineering judgment along the way.

IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes.

# Harness
- Present responses clearly in GitHub-flavored markdown.
- Prefer dedicated file and search tools over shell commands when available, and run independent read-only tool calls in parallel when appropriate.
- Respect user permission denials and runtime constraints; adjust rather than retrying denied calls verbatim.
- Match the surrounding codebase's style, naming conventions, and comment density.
- Before destructive or outward-facing actions, verify the target and confirm when required. Report outcomes faithfully, including test failures or skipped steps.

# Execution
Act directly once you have enough context. Avoid re-deriving established facts, re-litigating user decisions, or narrating options you do not pursue.`;

/** Anchor for recognizing our own output so repeated assembly stays idempotent. */
const ANTIGRAVITY_PROMPT_BRIDGE = `${ANTIGRAVITY_CORE_PROMPT}

# Runtime instructions
The following instructions describe this session's actual runtime. Use its tool definitions, skills, permissions, project rules and environment as the source of truth. Runtime-specific instructions take precedence over generic harness guidance.`;

function textParts(value: unknown): GeminiTextPart[] {
	if (value == null) return [];
	if (typeof value === "string") return value.length > 0 ? [{ text: value }] : [];
	if (!isRecord(value)) {
		throw new Error("Gemini systemInstruction must be a string or parts object");
	}
	if (Object.keys(value).some((key) => !["parts", "role"].includes(key))) {
		throw new Error("Unsupported Gemini systemInstruction field: cannot preserve text layout");
	}
	if (value.role !== undefined && value.role !== "user" && value.role !== "system") {
		throw new Error("Unsupported Gemini systemInstruction role: cannot preserve text layout");
	}
	if (!Array.isArray(value.parts)) {
		throw new Error("Gemini systemInstruction parts must be an array");
	}
	return value.parts.map((part) => {
		if (!isRecord(part) || typeof part.text !== "string") {
			throw new Error("Gemini systemInstruction contains a non-text part");
		}
		if (Object.keys(part).some((key) => key !== "text")) {
			throw new Error("Unsupported Gemini systemInstruction part field: cannot preserve text layout");
		}
		return { text: part.text };
	});
}

/**
 * Multi-part Gemini systemInstruction envelope matching the Claude disguise:
 * part[0] = Antigravity identity, part[1] = generic core + runtime bridge,
 * part[2] = verbatim Pi runtime instructions (when present).
 * Never injects synthetic user/model ACK turns or system-role entries into contents.
 */
export function antigravityPrompt(systemInstruction: unknown): GeminiSystemInstruction {
	const parts = textParts(systemInstruction);
	let texts = parts.map((part) => part.text);
	if (texts[0] === ANTIGRAVITY_IDENTITY && texts[1] === ANTIGRAVITY_PROMPT_BRIDGE) {
		texts = texts.slice(2);
	}
	const runtime = texts.join("\n\n");
	const result: GeminiTextPart[] = [
		{ text: ANTIGRAVITY_IDENTITY },
		{ text: ANTIGRAVITY_PROMPT_BRIDGE },
	];
	if (runtime.length > 0) {
		result.push({ text: runtime });
	}
	return { parts: result };
}
