/**
 * Accuracy / speed evaluation of the whole check against real pages and a real model.
 * Runs inside pi so that it uses the session's providers and logins:
 *
 *   pi -p --no-session -ne -e scripts/eval-extension.ts "/guard-eval eval/cases.json"
 *
 * Environment:
 *   GUARD_EVAL_MODEL   provider/model for stage 2 (default: automatic choice)
 *   GUARD_EVAL_OUT     write the full results as JSON to this file
 *   GUARD_EVAL_ONLY    comma-separated case ids
 *   GUARD_EVAL_RUNS    repeat each case this many times (default 1)
 *   GUARD_EVAL_THINKING  thinking level of the judge (default: off)
 */

import { readFile, writeFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { checkAnswer } from "../src/check.ts";
import { defaultConfig } from "../src/config.ts";
import { createDispatcher } from "../src/dispatcher.ts";
import { runCommand } from "../src/exec.ts";
import { canonicalKey } from "../src/extractor.ts";
import { Grounder } from "../src/grounding.ts";
import { pickGroundingModel } from "../src/model.ts";
import { Resolvers } from "../src/resolvers/index.ts";
import { THINKING_LEVELS, type ThinkingSetting } from "../src/types.ts";

interface Case {
	id: string;
	answer: string;
	expect: Record<string, "ok" | "missing" | "unsupported" | "unverified">;
}

export default function evalExtension(pi: ExtensionAPI): void {
	pi.registerCommand("guard-eval", {
		description: "Run the citation-check evaluation set",
		handler: async (args, ctx) => {
			const file = args.trim() || "eval/cases.json";
			let cases = JSON.parse(await readFile(file, "utf8")) as Case[];
			const only = process.env.GUARD_EVAL_ONLY?.split(",").map((s) => s.trim());
			if (only) cases = cases.filter((c) => only.includes(c.id));
			const runs = Number(process.env.GUARD_EVAL_RUNS) || 1;

			const config = defaultConfig();
			const [provider, ...rest] = (process.env.GUARD_EVAL_MODEL ?? "").split("/");
			if (provider && rest.length > 0) {
				config.grounding.provider = provider;
				config.grounding.model = rest.join("/");
			}
			if (process.env.GUARD_EVAL_MAXCHARS) config.grounding.maxChars = Number(process.env.GUARD_EVAL_MAXCHARS);
			if (process.env.GUARD_EVAL_RETRYCHARS) config.grounding.retryMaxChars = Number(process.env.GUARD_EVAL_RETRYCHARS);
			const thinking = process.env.GUARD_EVAL_THINKING as ThinkingSetting | undefined;
			if (thinking && (THINKING_LEVELS as readonly string[]).includes(thinking)) config.grounding.thinking = thinking;
			const picked = pickGroundingModel(config.grounding, ctx.modelRegistry, ctx.model, ctx.scopedModels.map((s) => s.model));
			const net = createDispatcher(config.http);
			const resolvers = new Resolvers({ config, dispatcher: net.dispatcher, proxyConfigured: net.proxyConfigured, exec: runCommand, agentDir: getAgentDir() });

			// Counts what the judge calls cost: the reasoning tokens show whether thinking was really on or off.
			const usage = { calls: 0, input: 0, output: 0, reasoning: 0 };
			const registry: Pick<typeof ctx.modelRegistry, "streamSimple"> = {
				streamSimple: (model, context, options) => {
					const stream = ctx.modelRegistry.streamSimple(model, context, options);
					const result = stream.result.bind(stream);
					stream.result = async () => {
						const msg = await result();
						usage.calls++;
						usage.input += (msg.usage?.input ?? 0) + (msg.usage?.cacheRead ?? 0) + (msg.usage?.cacheWrite ?? 0);
						usage.output += msg.usage?.output ?? 0;
						usage.reasoning += msg.usage?.reasoning ?? 0;
						return msg;
					};
					return stream;
				},
			};
			let grounder = new Grounder({ model: picked.model, registry, config: config.grounding });
			const errors = new Set<string>();
			const log = (s: string) => process.stderr.write(`${s}\n`);
			log(`model: ${grounder.modelLabel} (${picked.how}), thinking ${config.grounding.thinking}${picked.warning ? ` — ${picked.warning}` : ""} · ${cases.length} case(s) × ${runs}`);

			const rows: Record<string, unknown>[] = [];
			let right = 0;
			let total = 0;
			const wrong: string[] = [];
			const caseMs: number[] = [];
			const groundMs: number[] = [];
			for (let run = 0; run < runs; run++) {
				// A fresh judge per run: verdicts are memoised per citation.
				if (run > 0) {
					if (grounder.lastError) errors.add(grounder.lastError);
					grounder = new Grounder({ model: picked.model, registry, config: config.grounding });
				}
				for (const c of cases) {
					// Each case pays for its own requests, as a fresh answer would.
					resolvers.clear();
					const judge = grounder;
					const report = await checkAnswer(c.answer, [], 0, { config, resolvers, judge: (input, signal) => judge.judge(input, signal) }, new AbortController().signal);
					caseMs.push(report.ms);
					for (const [url, want] of Object.entries(c.expect)) {
						const f = report.findings.find((x) => canonicalKey(x.url) === canonicalKey(url));
						const got = f?.status ?? "not-checked";
						total++;
						const ok = got === want;
						if (ok) right++;
						else wrong.push(`${c.id}: ${url} want ${want}, got ${got} — ${f?.reason ?? ""}`);
						if (f?.grounding?.ms) groundMs.push(f.grounding.ms);
						rows.push({ case: c.id, run, url, want, got, ok, reason: f?.reason, via: f?.evidence.via, resolveMs: f?.evidence.ms, verdict: f?.grounding?.verdict, groundMs: f?.grounding?.ms, passes: f?.grounding?.passes, caseMs: report.ms });
						log(`${ok ? "PASS" : "FAIL"} ${c.id.padEnd(24)} ${want.padEnd(11)} ${got.padEnd(11)} ${String(report.ms).padStart(5)}ms ${f?.grounding ? `${f.grounding.verdict}/${f.grounding.passes}p/${f.grounding.ms}ms` : ""} ${ok ? "" : `${f?.reason ?? ""} | judge: ${f?.grounding?.detail ?? ""} | quote: ${f?.grounding?.quote ?? ""}`}`);
					}
				}
			}
			const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;
			if (grounder.lastError) errors.add(grounder.lastError);
			const per = (n: number) => (usage.calls ? Math.round(n / usage.calls) : 0);
			const summary = {
				model: grounder.modelLabel,
				thinking: config.grounding.thinking,
				accuracy: `${right}/${total} (${((right / total) * 100).toFixed(1)}%)`,
				caseMs: { p50: pct(caseMs, 0.5), p90: pct(caseMs, 0.9), max: Math.max(...caseMs) },
				groundMs: { p50: pct(groundMs, 0.5), p90: pct(groundMs, 0.9), max: Math.max(0, ...groundMs) },
				judgeCalls: usage.calls,
				tokensPerCall: { input: per(usage.input), output: per(usage.output), reasoning: per(usage.reasoning) },
				wrong,
				judgeErrors: [...errors],
			};
			log(JSON.stringify(summary, null, 2));
			if (process.env.GUARD_EVAL_OUT) await writeFile(process.env.GUARD_EVAL_OUT, JSON.stringify({ summary, rows }, null, 2));
			await resolvers.close();
			await net.dispatcher.close();
		},
	});
}
