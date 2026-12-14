/**
 * Antigravity tool-schema lowering and request normalization aligned with
 * Aether's `crates/aether-provider/transport/src/antigravity/{request,schema}.rs`.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MAX_NODES = 4096;
const MAX_BYTES = 1024 * 1024;
const MAX_DEPTH = 64;

class SchemaBudget {
	private nodesLeft = MAX_NODES;
	private bytesLeft = MAX_BYTES;
	exhausted = false;

	charge(value: unknown): boolean {
		if (this.exhausted || this.nodesLeft === 0) {
			this.exhausted = true;
			return false;
		}
		this.nodesLeft--;
		const bytes = Buffer.byteLength(JSON.stringify(value));
		if (bytes > this.bytesLeft) {
			this.exhausted = true;
			return false;
		}
		this.bytesLeft -= bytes;
		return true;
	}
}

const VALID_SCHEMA_TYPES = new Set(["array", "boolean", "integer", "null", "number", "object", "string"]);

function jsonSchemaType(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const lower = value.trim().toLowerCase();
	return VALID_SCHEMA_TYPES.has(lower) ? lower : undefined;
}

function jsonSchemaNonNegativeInteger(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
	if (typeof value === "string" && /^\d+$/.test(value)) {
		const parsed = Number(value);
		if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
	}
	return undefined;
}

function jsonSchemaStringArray(value: unknown, requireNonEmpty: boolean): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const seen = new Set<string>();
	const result: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") return undefined;
		if (!seen.has(item)) {
			seen.add(item);
			result.push(item);
		}
	}
	return !requireNonEmpty || result.length > 0 ? result : undefined;
}

function resolvePointer(root: unknown, reference: string): Record<string, unknown> | undefined {
	if (!reference.startsWith("#")) return undefined;
	const pointer = reference.slice(1);
	if (pointer === "") return isRecord(root) ? root : undefined;
	if (!pointer.startsWith("/")) return undefined;
	let current: unknown = root;
	for (const segment of pointer.slice(1).split("/")) {
		const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
		if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, key)) {
			current = current[key];
		} else if (Array.isArray(current) && /^\d+$/.test(key)) {
			current = current[Number(key)];
		} else {
			return undefined;
		}
	}
	return isRecord(current) ? current : undefined;
}

function mergeRefSiblings(target: Record<string, unknown>, siblings: Record<string, unknown>): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...target };
	for (const [key, value] of Object.entries(siblings)) {
		if (key === "properties" && isRecord(merged.properties) && isRecord(value)) {
			const props: Record<string, unknown> = { ...merged.properties };
			for (const [name, child] of Object.entries(value)) {
				if (isRecord(props[name]) && isRecord(child)) {
					props[name] = mergeRefSiblings(props[name] as Record<string, unknown>, child);
				} else {
					props[name] = child;
				}
			}
			merged.properties = props;
		} else if (key === "required" && Array.isArray(merged.required) && Array.isArray(value)) {
			const seen = new Set(merged.required.filter((item): item is string => typeof item === "string"));
			const combined = [...merged.required];
			for (const name of value) {
				if (typeof name === "string" && !seen.has(name)) {
					seen.add(name);
					combined.push(name);
				}
			}
			merged.required = combined;
		} else if (["title", "description", "default", "example"].includes(key) || merged[key] === undefined) {
			merged[key] = value;
		}
	}
	return merged;
}

function isNullOnlySchema(value: unknown): boolean {
	if (!isRecord(value) || value.type !== "null") return false;
	return Object.keys(value).every((key) => key === "type" || key === "title" || key === "description");
}

function lowerSchema(
	value: unknown,
	root: unknown,
	resolving: Set<string>,
	depth: number,
	budget: SchemaBudget,
): Record<string, unknown> {
	if (!budget.charge(value) || depth >= MAX_DEPTH || !isRecord(value)) {
		return {};
	}
	const source: Record<string, unknown> = { ...value };
	if (typeof source.$ref === "string") {
		const reference = source.$ref;
		delete source.$ref;
		const target = resolvePointer(root, reference);
		if (target && !resolving.has(reference)) {
			resolving.add(reference);
			const loweredTarget = lowerSchema(target, root, resolving, depth + 1, budget);
			resolving.delete(reference);
			const loweredSiblings = lowerSchema(source, root, resolving, depth + 1, budget);
			return mergeRefSiblings(loweredTarget, loweredSiblings);
		}
	}

	let schema: Record<string, unknown> = {};
	if (typeof source.type === "string") {
		const normalized = jsonSchemaType(source.type);
		if (normalized) schema.type = normalized;
	} else if (Array.isArray(source.type)) {
		schema.type = [...source.type];
	}

	for (const key of ["format", "title", "description", "pattern"] as const) {
		if (typeof source[key] === "string") schema[key] = source[key];
	}
	if (typeof source.nullable === "boolean") schema.nullable = source.nullable;
	const enumValues = jsonSchemaStringArray(source.enum, true);
	if (enumValues) schema.enum = enumValues;
	for (const key of ["minimum", "maximum"] as const) {
		if (typeof source[key] === "number" && Number.isFinite(source[key])) schema[key] = source[key];
	}
	for (const key of ["minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties"] as const) {
		const parsed = jsonSchemaNonNegativeInteger(source[key]);
		if (parsed !== undefined) schema[key] = parsed;
	}
	const required = jsonSchemaStringArray(source.required, false);
	if (required) schema.required = required;
	const propertyOrdering = jsonSchemaStringArray(source.propertyOrdering, false);
	if (propertyOrdering) schema.propertyOrdering = propertyOrdering;
	for (const key of ["default", "example"] as const) {
		if (source[key] !== undefined) schema[key] = structuredClone(source[key]);
	}

	if (source.const !== undefined) {
		if (typeof source.const === "string") {
			schema.enum = [source.const];
			if (schema.type === undefined) schema.type = "string";
		} else {
			const prefix = typeof schema.description === "string" ? schema.description : "";
			schema.description = `${prefix}\nMust equal: ${JSON.stringify(source.const)}`.trim();
		}
	}
	if (Array.isArray(schema.enum) && !schema.enum.every((item) => typeof item === "string")) {
		delete schema.enum;
	}

	if (isRecord(source.properties)) {
		const properties: Record<string, unknown> = {};
		for (const [name, child] of Object.entries(source.properties)) {
			properties[name] = lowerSchema(child, root, resolving, depth + 1, budget);
		}
		schema.properties = properties;
	}
	if (source.items !== undefined) {
		schema.items = lowerSchema(source.items, root, resolving, depth + 1, budget);
	}

	const branches = Array.isArray(source.anyOf)
		? source.anyOf
		: Array.isArray(source.any_of)
			? source.any_of
			: Array.isArray(source.oneOf)
				? source.oneOf
				: undefined;
	if (branches && branches.length > 0) {
		const loweredBranches = branches.map((branch) => lowerSchema(branch, root, resolving, depth + 1, budget));
		const nonNullBranches = loweredBranches.filter((branch) => !isNullOnlySchema(branch));
		const hasNullBranch = nonNullBranches.length < loweredBranches.length;
		if (hasNullBranch && nonNullBranches.length === 1) {
			schema = mergeRefSiblings(nonNullBranches[0]!, schema);
			schema.nullable = true;
		} else if (hasNullBranch && nonNullBranches.length === 0) {
			if (schema.type === undefined) schema.type = "null";
		} else {
			schema.anyOf = nonNullBranches;
			if (hasNullBranch) schema.nullable = true;
		}
	}

	// Google Generative AI v1beta `FunctionDeclaration.parameters` (google.ai.generativelanguage.v1beta.Schema)
	// rejects `additionalProperties` with HTTP 400 (`Unknown name "additionalProperties"`).
	// Drop boolean `additionalProperties` and preserve schema-valued maps in `description`.
	const patterns = isRecord(source.patternProperties) ? source.patternProperties : undefined;
	const patternEntries = patterns ? Object.entries(patterns) : [];
	const wildcard = patternEntries.length === 1 && (patternEntries[0]![0] === ".*" || patternEntries[0]![0] === "^.*$")
		? patternEntries[0]![1]
		: undefined;
	const additional = wildcard !== undefined
		? wildcard
		: patternEntries.length === 0
			? source.additionalProperties
			: undefined;
	if (additional !== undefined && typeof additional !== "boolean") {
		const loweredAdditional = lowerSchema(additional, root, resolving, depth + 1, budget);
		if (!budget.exhausted && Object.keys(loweredAdditional).length > 0) {
			const prefix = typeof schema.description === "string" ? schema.description : "";
			schema.description = `${prefix}\nAdditional property values: ${JSON.stringify(loweredAdditional)}`.trim();
			budget.charge(schema.description);
		}
	}

	if (Array.isArray(schema.type)) {
		const rawTypes = schema.type;
		delete schema.type;
		const nullable = rawTypes.includes("null");
		const types = [...new Set(rawTypes.map(jsonSchemaType).filter((t): t is string => t !== undefined && t !== "null"))].sort();
		if (types.length === 1) {
			schema.type = types[0];
		} else if (types.length > 1) {
			if (schema.anyOf === undefined) {
				schema.anyOf = types.map((t) => ({ type: t }));
			}
		} else if (nullable) {
			schema.type = "null";
		}
		if (nullable && types.length > 0) {
			schema.nullable = true;
		}
	}
	return schema;
}

function stringUnionLiterals(branches: unknown[]): string[] | undefined {
	if (branches.length === 0) return undefined;
	const literals = new Set<string>();
	for (const branch of branches) {
		if (!isRecord(branch)) return undefined;
		if (Object.keys(branch).some((key) => !["type", "enum", "description", "title"].includes(key))) {
			return undefined;
		}
		if (branch.type !== undefined && branch.type !== "string") return undefined;
		if (!Array.isArray(branch.enum) || branch.enum.length === 0) return undefined;
		for (const item of branch.enum) {
			if (typeof item !== "string") return undefined;
			literals.add(item);
		}
	}
	return [...literals].sort();
}

function lowerClaudeUnions(value: unknown, budget: SchemaBudget): boolean {
	if (!isRecord(value)) return true;
	if (Array.isArray(value.anyOf)) {
		const branches = value.anyOf;
		delete value.anyOf;
		let literals = stringUnionLiterals(branches);
		if (literals && Array.isArray(value.enum)) {
			const existing = new Set(value.enum);
			literals = literals.filter((item) => existing.has(item));
			if (literals.length === 0) literals = undefined;
		}
		if (literals) {
			if (value.type === undefined) value.type = "string";
			value.enum = literals;
		} else {
			const guidance = JSON.stringify(branches);
			const original = typeof value.description === "string" ? value.description : "";
			value.description = `${original}\nAccepted alternatives (validate against the original tool schema): ${guidance}`.trim();
			if (!budget.charge(value.description)) return false;
		}
	}
	if (isRecord(value.properties)) {
		for (const child of Object.values(value.properties)) {
			if (!lowerClaudeUnions(child, budget)) return false;
		}
	}
	if (value.items !== undefined && !lowerClaudeUnions(value.items, budget)) return false;
	return true;
}

/**
 * Normalize builtin tool names (`google_search` -> `googleSearch`) and lower
 * function declaration schemas (`parametersJsonSchema` -> `parameters`) to
 * match Aether's Antigravity transport contract.
 */
export function normalizeAntigravityTools(tools: unknown, modelId: string): unknown {
	if (!Array.isArray(tools)) return tools;
	const budget = new SchemaBudget();
	const isClaude = modelId.trim().toLowerCase().startsWith("claude-");
	return tools.map((tool) => {
		if (!isRecord(tool)) return tool;
		const next: Record<string, unknown> = { ...tool };
		if (next.google_search !== undefined) {
			const payload = next.google_search;
			delete next.google_search;
			if (next.googleSearch === undefined) next.googleSearch = payload;
		}
		for (const key of ["functionDeclarations", "function_declarations"] as const) {
			if (!Array.isArray(next[key])) continue;
			next[key] = (next[key] as unknown[]).map((declaration) => {
				if (!isRecord(declaration)) return declaration;
				const decl: Record<string, unknown> = { ...declaration };
				if (decl.parametersJsonSchema !== undefined) {
					const raw = decl.parametersJsonSchema;
					delete decl.parametersJsonSchema;
					if (decl.parameters === undefined) decl.parameters = raw;
				}
				if (decl.parameters_json_schema !== undefined) {
					const raw = decl.parameters_json_schema;
					delete decl.parameters_json_schema;
					if (decl.parameters === undefined) decl.parameters = raw;
				}
				if (decl.parameters !== undefined) {
					const lowered = lowerSchema(decl.parameters, decl.parameters, new Set(), 0, budget);
					if (budget.exhausted) {
						throw new Error("Antigravity tool schema budget exceeded");
					}
					if (isClaude && !lowerClaudeUnions(lowered, budget)) {
						throw new Error("Antigravity tool schema budget exceeded");
					}
					decl.parameters = lowered;
				}
				return decl;
			});
		}
		return next;
	});
}

/**
 * Claude models behind Antigravity require replayable thought signatures on
 * historical thinking parts; omit unsigned thoughts without touching Gemini models.
 */
export function normalizeAntigravityClaudeThoughtHistory(contents: unknown[], modelId: string): unknown[] {
	if (!modelId.trim().toLowerCase().startsWith("claude-")) return contents;
	const result: unknown[] = [];
	for (const message of contents) {
		if (!isRecord(message) || message.role !== "model" || !Array.isArray(message.parts)) {
			result.push(message);
			continue;
		}
		const previousLen = message.parts.length;
		const filtered = message.parts.filter((part) => {
			if (!isRecord(part) || part.thought !== true) return true;
			return ["thoughtSignature", "thought_signature"].some(
				(key) => typeof part[key] === "string" && (part[key] as string).trim().length > 0,
			);
		});
		if (filtered.length > 0 || filtered.length === previousLen) {
			result.push({ ...message, parts: filtered });
		}
	}
	return result;
}
