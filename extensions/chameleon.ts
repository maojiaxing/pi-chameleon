/** Pi entry: Claude Code, Codex CLI, and Antigravity/Gemini request compatibility. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createChameleonExtension } from "../src/index.ts";

export default function chameleonExtension(pi: ExtensionAPI): void | Promise<void> {
	return createChameleonExtension()(pi);
}
