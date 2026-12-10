import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InMemoryCredentialStore, InMemoryModelsStore, type Api, type FetchFunction, type Model } from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { createChameleonExtension } from "../src/index.ts";
import { createSnapshotRepository } from "../src/discovery/snapshot.ts";
import { ANTIGRAVITY_VERSION } from "../src/gemini/identity.ts";
import { deferred } from "./diagnostics-session.ts";
import { geminiTextResponse } from "./fixtures.ts";

const geminiDiagnosticModel: Model<Api> = {
	id: "gemini-private-model-sentinel", name: "private-gemini-name-sentinel", provider: "chameleon-gemini", api: "google-generative-ai",
	baseUrl: "https://private-gemini-url-sentinel.example.test/v1beta", reasoning: false, input: ["text"], contextWindow: 32_768, maxTokens: 4_096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

async function geminiDiagnosticSession(options: { discovered?: boolean } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "pi-chameleon-gemini-diagnostics-"));
	const agentDir = join(directory, "agent");
	await mkdir(agentDir);
	const path = join(agentDir, "models.json");
	await writeFile(path, JSON.stringify({ providers: {
		"chameleon-gemini": { baseUrl: geminiDiagnosticModel.baseUrl, apiKey: "private-gemini-key-sentinel",
			models: options.discovered ? [] : [{ ...geminiDiagnosticModel, baseUrl: undefined, provider: undefined }] },
	} }));
	const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: path,
		modelsStore: new InMemoryModelsStore(), refreshOnCreate: false, allowModelNetwork: false });
	const registry = new ModelRegistry(runtime);
	const settings = SettingsManager.inMemory({ defaultProvider: "chameleon-gemini", defaultModel: geminiDiagnosticModel.id });
	const started = deferred<void>();
	let discoveryCalls = 0;
	const loader = new DefaultResourceLoader({ cwd: directory, agentDir, settingsManager: settings,
		noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		extensionFactories: [{ name: "gemini-diagnostic-real-extension", factory: createChameleonExtension({
			repository: createSnapshotRepository({ directory: join(directory, "catalogs") }),
			fetch: async () => {
				discoveryCalls++;
				started.resolve();
				return Response.json({
					models: options.discovered
						? [{ name: `models/${geminiDiagnosticModel.id}`, supportedGenerationMethods: ["generateContent"] }]
						: [],
				});
			},
		}) }],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const manager = SessionManager.inMemory(directory);
	const { session } = await createAgentSession({ cwd: directory, agentDir, modelRuntime: runtime, resourceLoader: loader,
		settingsManager: settings, sessionManager: manager, model: geminiDiagnosticModel, noTools: "all" });
	const notifications: string[] = [];
	const ui = { notify(message: string) { notifications.push(message); } } as ExtensionUIContext;
	await new Promise<void>((resolve) => setImmediate(resolve));
	await runtime.refresh({ providers: ["chameleon-gemini"], allowNetwork: false });
	await session.bindExtensions({ uiContext: ui, mode: "print" });
	await started.promise;
	await new Promise<void>((resolve) => setImmediate(resolve));
	await registry.refresh({ providers: ["chameleon-gemini"], allowNetwork: true, force: true });
	const model = registry.find("chameleon-gemini", geminiDiagnosticModel.id)!;
	assert.ok(model);
	let chatFetch: FetchFunction = async () => geminiTextResponse();
	session.agent.streamFunction = (selected, transcript, streamOptions) => registry.streamSimple(selected, transcript, { ...streamOptions, fetch: chatFetch });
	return {
		session, registry, model, manager, notifications,
		discoveryCalls: () => discoveryCalls,
		setFetch(fetch: FetchFunction) { chatFetch = fetch; },
		async command(command: string) { await session.prompt(`/chameleon-diagnostics ${command}`); },
		async status(): Promise<any> {
			await session.prompt("/chameleon-diagnostics status");
			const message = notifications.at(-1)!;
			assert.match(message, /^Chameleon diagnostics: /);
			return JSON.parse(message.slice("Chameleon diagnostics: ".length));
		},
		async close() {
			await session.abort();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			await rm(directory, { recursive: true, force: true, maxRetries: 3 });
		},
	};
}

for (const discovered of [false, true]) {
	test(`Gemini diagnostics are opt-in, observe ${discovered ? "discovered" : "explicit"} chats with Antigravity rules, and leak zero secrets`, { timeout: 25_000 }, async () => {
		const h = await geminiDiagnosticSession({ discovered });
		try {
			let requests = 0;
			h.setFetch(async () => { requests++; return geminiTextResponse(); });
			assert.deepEqual(await h.status(), { enabled: false, incomplete: false, inflight: [], latest: null });
			await h.session.prompt("private-gemini-prompt-sentinel");
			assert.equal(requests, 1);
			assert.equal((await h.status()).latest, null);

			await h.command("on");
			await h.session.prompt("private-gemini-second-prompt-sentinel");
			const status = await h.status();
			assert.equal(requests, 2);
			assert.equal(status.enabled, true);
			assert.equal(status.incomplete, false);
			assert.deepEqual(status.inflight, []);
			assert.deepEqual(status.latest.rules, [{ name: "antigravity", version: ANTIGRAVITY_VERSION, applied: true }]);
			assert.deepEqual(status.latest.stages, ["adapted", "final-observed", "dispatched", "http", "terminal"]);
			assert.equal(status.latest.httpStatus, 200);
			assert.equal(status.latest.terminal, "success");
			assert.equal(status.latest.identityConsistent, true);
			assert.equal(status.latest.toolCount, 0);
			assert.ok(status.latest.blockCount >= 3);
			assert.ok(!JSON.stringify(status).includes("sentinel"));

			// Also verify /chameleon-models-refresh gemini command in real session
			const beforeDiscovery = h.discoveryCalls();
			await h.session.prompt("/chameleon-models-refresh gemini");
			assert.equal(h.discoveryCalls(), beforeDiscovery + 1);
			assert.ok(h.notifications.some((note) => note.includes("Chameleon Gemini")));

			// Unconfigured sibling providers must stay silent on startup and unfiltered refresh
			assert.ok(!h.notifications.some((note) => note.includes("Chameleon Claude") || note.includes("Chameleon Codex")));
			await h.session.prompt("/chameleon-models-refresh");
			assert.ok(!h.notifications.some((note) => note.includes("Chameleon Claude") || note.includes("Chameleon Codex")));

			// Explicitly targeting an unconfigured provider reports its unconfigured state
			await h.session.prompt("/chameleon-models-refresh claude");
			assert.ok(h.notifications.some((note) => note.includes("Chameleon Claude") && note.includes("未确认地址或鉴权")));
		} finally {
			await h.close();
		}
	});
}

test("Gemini diagnostics classify HTTP error and hook rejection distinctly without leaking secrets", { timeout: 25_000 }, async () => {
	const h = await geminiDiagnosticSession();
	try {
		await h.command("on");
		h.setFetch(async () => new Response("private-http-error-sentinel", { status: 403 }));
		await h.session.prompt("trigger http error");
		const httpStatus = await h.status();
		assert.equal(httpStatus.latest.httpStatus, 403);
		assert.equal(httpStatus.latest.terminal, "error");
		assert.equal(httpStatus.latest.failure, "http-error");
		assert.ok(!JSON.stringify(httpStatus).includes("sentinel"));

		const hookStream = h.registry.streamSimple(h.model, { messages: [{ role: "user", content: "hook test", timestamp: 0 }] }, {
			apiKey: "private-key-sentinel",
			sessionId: h.manager.getSessionId(),
			onPayload() { throw new Error("private-hook-error-sentinel"); },
			fetch: async () => geminiTextResponse(),
		});
		const hookResult = await hookStream.result();
		assert.equal(hookResult.stopReason, "error");
		const hookStatus = await h.status();
		assert.equal(hookStatus.latest.terminal, "error");
		assert.equal(hookStatus.latest.failure, "hook");
		assert.ok(!JSON.stringify(hookStatus).includes("sentinel"));
	} finally {
		await h.close();
	}
});
