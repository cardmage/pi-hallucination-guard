/**
 * pi-hallucination-guard: checks the URLs an answer cites as its sources.
 *
 *   Stage 1 — the URL exists (HTTP, GitHub API via `gh`, Jira / Confluence API, a custom command,
 *             a logged-in browser, or a tool result already in the conversation).
 *   Stage 2 — the page says what it is cited for (a small, fast model reads the relevant passages).
 *
 * A failing answer is sent back to the agent for a rewrite (mode "rewrite", up to `maxRewrites`
 * per user prompt) or reported to the user (mode "warn").
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { type CheckDeps, type CheckReport, checkAnswer, selectUrls, speculate } from "./check.ts";
import { defaultConfig, getConfigPath, loadConfig } from "./config.ts";
import { ContextIndex } from "./context.ts";
import { closeDispatcher, createDispatcher, type DispatcherBuild } from "./dispatcher.ts";
import { runCommand } from "./exec.ts";
import { assistantText, CUSTOM_TYPE, type LooseMessage, lastAssistantIndex } from "./extractor.ts";
import { Grounder } from "./grounding.ts";
import { pickGroundingModel } from "./model.ts";
import { actionable, buildFullReport, buildRewriteMessage, buildStatus, buildWarning, classify, slim } from "./report.ts";
import { Resolvers } from "./resolvers/index.ts";
import { trace } from "./trace.ts";
import type { GuardConfig } from "./types.ts";

export const STATUS_KEY = "pi-hallucination-guard";
export const COMMAND = "citation-guard";

export interface GuardOptions {
	/** Check loopback / private hosts too (tests). */
	allowPrivate?: boolean;
	/** Use this config instead of the file (tests). */
	config?: GuardConfig;
}

interface GuardState {
	config: GuardConfig;
	configPath: string;
	net: DispatcherBuild | undefined;
	resolvers: Resolvers | undefined;
	grounder: { key: string; grounder: Grounder; how: string } | undefined;
	rewriteCount: number;
	warned: Set<string>;
	prefetch: {
		controller: AbortController;
		scannedLength: number;
		started: { resolved: Set<string>; judged: Set<string> };
		/** Conversation before the message being streamed. */
		context: ContextIndex | undefined;
	};
	last: CheckReport | undefined;
}

function newPrefetch(): GuardState["prefetch"] {
	return { controller: new AbortController(), scannedLength: 0, started: { resolved: new Set(), judged: new Set() }, context: undefined };
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "warning"): void {
	if (!ctx.hasUI) {
		// Print / JSON mode has no notification area; stderr keeps stdout clean for the answer.
		if (type !== "info") process.stderr.write(`${message}\n`);
		return;
	}
	try {
		ctx.ui.notify(message, type);
	} catch {
		// UI unavailable
	}
}

/** Output of a command the user ran: a notification in the UI, stderr otherwise (pi keeps stdout for the answer). */
function say(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) notify(ctx, message, type);
	else process.stderr.write(`${message}\n`);
}

function setStatus(ctx: ExtensionContext, text: string | undefined): void {
	if (!ctx.hasUI) return;
	try {
		ctx.ui.setStatus(STATUS_KEY, text);
	} catch {
		// UI unavailable
	}
}

export function createGuard(options: GuardOptions = {}) {
	return function piHallucinationGuard(pi: ExtensionAPI): void {
		const state: GuardState = {
			config: options.config ?? defaultConfig(),
			configPath: "",
			net: undefined,
			resolvers: undefined,
			grounder: undefined,
			rewriteCount: 0,
			warned: new Set(),
			prefetch: newPrefetch(),
			last: undefined,
		};

		const warnOnce = (ctx: ExtensionContext, message: string) => {
			if (state.warned.has(message)) return;
			state.warned.add(message);
			notify(ctx, message, "warning");
		};

		const shutdown = async () => {
			state.prefetch.controller.abort();
			const { net, resolvers } = state;
			state.net = undefined;
			state.resolvers = undefined;
			state.grounder = undefined;
			await resolvers?.close();
			await closeDispatcher(net?.dispatcher);
		};

		pi.on("session_start", async (_event, ctx) => {
			await shutdown();
			state.rewriteCount = 0;
			state.warned.clear();
			state.last = undefined;
			state.prefetch = newPrefetch();

			const agentDir = getAgentDir();
			state.configPath = getConfigPath(agentDir);
			if (!options.config) {
				const loaded = await loadConfig(state.configPath);
				state.config = loaded.config;
				if (loaded.warnings.length > 0) {
					notify(ctx, `pi-hallucination-guard: problems in ${state.configPath}:\n${loaded.warnings.map((w) => `• ${w}`).join("\n")}`, "warning");
				}
			}
			if (!state.config.enabled) return;
			try {
				state.net = createDispatcher(state.config.http);
				for (const w of state.net.warnings) notify(ctx, `pi-hallucination-guard: ${w}`, "warning");
			} catch (err) {
				notify(ctx, `pi-hallucination-guard: cannot create HTTP client (${err instanceof Error ? err.message : String(err)})`, "warning");
			}
			state.resolvers = new Resolvers({
				config: state.config,
				...(state.net ? { dispatcher: state.net.dispatcher, proxyConfigured: state.net.proxyConfigured } : {}),
				exec: runCommand,
				agentDir,
				...(options.allowPrivate ? { allowPrivate: true } : {}),
			});
			state.resolvers.warmUp();
		});

		pi.on("session_shutdown", shutdown);

		pi.on("before_agent_start", (event, ctx) => {
			// A new user prompt starts a new rewrite budget. Rewrite continuations never pass here.
			if (event.messageType === "user") state.rewriteCount = 0;
			state.resolvers?.forgetChangeable();
			setStatus(ctx, undefined);
		});

		// Any tool may have merged, edited or created what an earlier lookup saw.
		pi.on("tool_execution_end", () => state.resolvers?.forgetChangeable());

		/** Stage 2 judge for the current session model / configuration. */
		const grounderFor = (ctx: ExtensionContext): Grounder | undefined => {
			const cfg = state.config.grounding;
			if (!cfg.enabled) return undefined;
			const picked = pickGroundingModel(
				cfg,
				ctx.modelRegistry,
				ctx.model,
				ctx.scopedModels.map((s) => s.model),
			);
			if (picked.warning) warnOnce(ctx, `pi-hallucination-guard: ${picked.warning}`);
			if (!picked.model) {
				warnOnce(ctx, "pi-hallucination-guard: no model available for grounding; only checking that URLs exist");
				return undefined;
			}
			const key = `${picked.model.provider}/${picked.model.id}`;
			if (state.grounder?.key !== key) {
				state.grounder = { key, how: picked.how, grounder: new Grounder({ model: picked.model, registry: ctx.modelRegistry, config: cfg }) };
			}
			return state.grounder.grounder;
		};

		const depsFor = (ctx: ExtensionContext): CheckDeps | undefined => {
			if (!state.resolvers) return undefined;
			const grounder = grounderFor(ctx);
			return {
				config: state.config,
				resolvers: state.resolvers,
				...(grounder ? { judge: (input, signal) => grounder.judge(input, signal) } : {}),
				...(options.allowPrivate ? { allowPrivate: true } : {}),
			};
		};

		const branchMessages = (ctx: ExtensionContext): LooseMessage[] =>
			ctx.sessionManager
				.getBranch()
				.map((e) => ((e as { type?: string }).type === "message" ? (e as unknown as { message: LooseMessage }).message : undefined))
				.filter((m): m is LooseMessage => m !== undefined);

		// The check starts while the answer is still being written: URLs are resolved as they appear and
		// finished paragraphs are judged, so little is left to do when the answer ends.
		pi.on("message_update", (event, ctx) => {
			const cfg = state.config;
			if (!cfg.enabled || !cfg.prefetch || !state.resolvers) return;
			const text = assistantText(event.message as unknown as LooseMessage);
			const pf = state.prefetch;
			if (text.length < pf.scannedLength) {
				// A new message started.
				pf.scannedLength = 0;
				pf.started = { resolved: new Set(), judged: new Set() };
				pf.context = undefined;
			}
			if (text.length - pf.scannedLength < 120) return;
			pf.scannedLength = text.length;
			if (!text.includes("://")) return;
			const deps = depsFor(ctx);
			if (!deps) return;
			try {
				if (cfg.trustContext && !pf.context) {
					const messages = branchMessages(ctx);
					pf.context = new ContextIndex(messages, messages.length, cfg.github.hosts);
				}
				speculate(text, pf.context, deps, pf.controller.signal, pf.started);
			} catch {
				// Speculation is an optimisation; the final check does the real work.
			}
		});

		pi.on("agent_before_settle", async (event, ctx) => {
			const cfg = state.config;
			if (!cfg.enabled || event.outcome !== "completed") return undefined;
			const deps = depsFor(ctx);
			if (!deps) return undefined;

			const messages = event.context.contextMessages as unknown as LooseMessage[];
			const idx = lastAssistantIndex(messages);
			if (idx < 0) return undefined;
			const answer = assistantText(messages[idx]);
			if (!answer.trim()) return undefined;
			const count = selectUrls(answer, deps).candidates.length;
			if (count === 0) return undefined;

			// The run has ended, so ctx.signal is usually undefined: Esc in the TUI is the way to cancel.
			const controller = new AbortController();
			const onAbort = () => controller.abort();
			ctx.signal?.addEventListener("abort", onAbort, { once: true });
			if (ctx.signal?.aborted) controller.abort();
			let unsubscribeInput: (() => void) | undefined;
			if (ctx.mode === "tui" && ctx.hasUI) {
				try {
					unsubscribeInput = ctx.ui.onTerminalInput((data) => {
						if (matchesKey(data, "escape")) controller.abort();
						return undefined;
					});
				} catch {
					unsubscribeInput = undefined;
				}
			}
			setStatus(ctx, `citations: checking ${count} URL(s)… (Esc to skip)`);

			let report: CheckReport;
			try {
				report = await checkAnswer(answer, messages, idx, deps, controller.signal);
			} finally {
				ctx.signal?.removeEventListener("abort", onAbort);
				unsubscribeInput?.();
			}
			if (controller.signal.aborted) {
				setStatus(ctx, undefined);
				return undefined;
			}
			state.last = report;
			const grounderError = state.grounder?.grounder.lastError;
			if (grounderError) warnOnce(ctx, `pi-hallucination-guard: ${grounderError} (statements passed unchecked)`);

			const outcome = classify(report.findings);
			const todo = actionable(outcome, cfg.unverified);
			const rewrite = todo.length > 0 && cfg.mode === "rewrite" && state.rewriteCount < cfg.maxRewrites;
			void trace({
				event: "check",
				ms: report.ms,
				timedOut: report.timedOut,
				model: state.grounder?.key,
				action: rewrite ? "rewrite" : todo.length > 0 ? "warn" : "pass",
				findings: report.findings.map((f) => ({ ...slim(f), ms: f.evidence.ms, groundMs: f.grounding?.ms, passes: f.grounding?.passes })),
				skipped: report.skipped,
			});
			setStatus(ctx, buildStatus(report));

			const showUnverified = cfg.unverified === "warn" ? outcome.unverified.length > 0 : cfg.unverified === "agent" && outcome.needLogin.length > 0;
			if (todo.length === 0 && !showUnverified) return undefined;

			if (rewrite) {
				state.rewriteCount++;
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message" as const,
							customType: CUSTOM_TYPE,
							display: true,
							content: buildRewriteMessage(outcome, cfg.unverified),
							details: { findings: todo.map(slim), attempt: state.rewriteCount },
						},
					],
					continue: true,
				};
			}

			notify(ctx, buildWarning(outcome, cfg.unverified, report.findings.length), "warning");
			return {
				entries: [
					...event.entries,
					{
						type: "custom" as const,
						customType: CUSTOM_TYPE,
						data: { findings: report.findings.filter((f) => f.status !== "ok").map(slim), rewrites: state.rewriteCount },
					},
				],
			};
		});

		pi.registerCommand(COMMAND, {
			description: "Citation check: status | check (re-check the last answer) | login <url> (browser sign-in)",
			getArgumentCompletions: (prefix: string) => {
				const items = ["status", "check", "login "].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v.trim() }));
				return items.length > 0 ? items : null;
			},
			handler: async (args, ctx) => {
				const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
				const cfg = state.config;
				if (!state.resolvers) {
					say(ctx, `pi-hallucination-guard is disabled ("enabled": false in ${state.configPath})`, "info");
					return;
				}
				if (sub === "login") {
					const url = rest[0];
					if (!url || !/^https?:\/\//i.test(url)) {
						say(ctx, `usage: /${COMMAND} login https://site.example/`, "warning");
						return;
					}
					say(ctx, "pi-hallucination-guard: a browser window is opening. Sign in, then close the window.", "info");
					try {
						await state.resolvers.browser.login(url);
						state.resolvers.clear();
						say(ctx, cfg.browser.enabled ? "pi-hallucination-guard: sign-in saved." : 'pi-hallucination-guard: sign-in saved. Set "browser": { "enabled": true } to use it.', "info");
					} catch (err) {
						say(ctx, `pi-hallucination-guard: ${err instanceof Error ? err.message : String(err)}`, "error");
					}
					return;
				}
				if (sub === "check") {
					const messages = branchMessages(ctx);
					const idx = lastAssistantIndex(messages);
					const deps = depsFor(ctx);
					if (idx < 0 || !deps) {
						say(ctx, "pi-hallucination-guard: no answer to check", "info");
						return;
					}
					setStatus(ctx, "citations: checking…");
					const report = await checkAnswer(assistantText(messages[idx]), messages, idx, deps, new AbortController().signal);
					state.last = report;
					setStatus(ctx, report.findings.length > 0 ? buildStatus(report) : undefined);
					say(ctx, buildFullReport(report), report.findings.some((f) => f.failed) ? "warning" : "info");
					return;
				}

				const grounder = grounderFor(ctx);
				const ghToken = cfg.github.enabled ? await state.resolvers.github.token("github.com") : undefined;
				const sites = cfg.atlassian.sites.map((s) => `${s.host} (${state.resolvers!.atlassian.tokenFor(s) ? "token found" : "no token: anonymous"})`);
				const lines = [
					`pi-hallucination-guard — config: ${state.configPath}`,
					`mode: ${cfg.mode} (max ${cfg.maxRewrites} rewrite(s)) · unverified: ${cfg.unverified} · budget: ${cfg.timeoutMs} ms`,
					`stage 2 (grounding): ${grounder ? `${grounder.modelLabel} (${state.grounder?.how}), thinking ${cfg.grounding.thinking}` : "off"}`,
					`http: ${state.net?.description ?? "unavailable"}`,
					`github: ${!cfg.github.enabled ? "off" : ghToken ? `token found${cfg.github.hosts.length ? `; enterprise hosts: ${cfg.github.hosts.join(", ")}` : ""}` : "no token (run `gh auth login`): public pages only"}`,
					`atlassian: ${!cfg.atlassian.enabled ? "off" : sites.length ? sites.join("; ") : "no sites configured: public instances only"}`,
					`commands: ${cfg.commands.length ? cfg.commands.map((c) => `${c.command} ← ${c.match.join(", ")}`).join("; ") : "none"}`,
					`browser: ${cfg.browser.enabled ? (state.resolvers.browser.executable ?? "no Chrome / Edge found") : "off"}`,
					...(state.last ? ["", buildFullReport(state.last)] : []),
				];
				say(ctx, lines.join("\n"), "info");
			},
		});
	};
}

export default createGuard();
