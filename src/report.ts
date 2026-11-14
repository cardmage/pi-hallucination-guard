/** Messages for the agent (rewrite request) and for the user (warnings, status). */

import type { CheckReport } from "./check.ts";
import type { UnverifiedPolicy, UrlFinding } from "./types.ts";

export const TAG = "[pi-hallucination-guard]";

/** A finding without the page text, for session entries and logs. */
export function slim(f: UrlFinding): Record<string, unknown> {
	const { text: _text, ...evidence } = f.evidence;
	return { url: f.url, status: f.status, reason: f.reason, via: evidence.via, ...(evidence.status ? { http: evidence.status } : {}), ...(f.grounding ? { verdict: f.grounding.verdict } : {}) };
}

export interface Outcome {
	missing: UrlFinding[];
	unsupported: UrlFinding[];
	/** Unverified URLs that need a login the guard does not have. */
	needLogin: UrlFinding[];
	unverified: UrlFinding[];
	ok: UrlFinding[];
}

export function classify(findings: readonly UrlFinding[]): Outcome {
	const unverified = findings.filter((f) => f.status === "unverified");
	return {
		missing: findings.filter((f) => f.status === "missing"),
		unsupported: findings.filter((f) => f.status === "unsupported"),
		needLogin: unverified.filter((f) => f.evidence.authRequired === true),
		unverified,
		ok: findings.filter((f) => f.status === "ok"),
	};
}

/** The URLs the agent is asked to act on, given the policy for unverified ones. */
export function actionable(o: Outcome, policy: UnverifiedPolicy): UrlFinding[] {
	return [...o.missing, ...o.unsupported, ...(policy === "agent" ? o.needLogin : [])];
}

function strip(reason: string, prefix: string): string {
	return reason.startsWith(prefix) ? reason.slice(prefix.length) : reason;
}

/** Feedback sent to the agent. */
export function buildRewriteMessage(o: Outcome, policy: UnverifiedPolicy): string {
	const parts: string[] = [`${TAG} Automatic check of the sources cited in your last answer. These citations failed:`];
	if (o.missing.length > 0) {
		parts.push("", "These URLs do not exist — delete the links:", ...o.missing.map((f) => `- ${f.url} — ${strip(f.reason, "does not exist: ")}`));
	}
	if (o.unsupported.length > 0) {
		parts.push(
			"",
			"These pages exist, but do not support the statement they are attached to — correct the statement to match the page, or delete the link:",
			...o.unsupported.map((f) => `- ${f.url} — ${f.reason}`),
		);
	}
	if (policy === "agent" && o.needLogin.length > 0) {
		parts.push(
			"",
			"These URLs need a login and could not be opened by the checker. Open each one with your own tools (an MCP server, gh, …) to confirm that it exists and says what you claim; delete the ones you cannot open:",
			...o.needLogin.map((f) => `- ${f.url} — ${strip(f.reason, "could not verify: ")}`),
		);
	}
	parts.push(
		"",
		"Now write your previous answer again with only these corrections applied. Keep its language, its structure and every other sentence and link. A statement whose link you delete may stay, without a link, if you are confident in it; otherwise soften or delete it. Do not add a URL unless you opened it with a tool in this session; never guess or construct URLs.",
		"Output the corrected answer only: no apology, no list of changes, no mention of this check.",
	);
	return parts.join("\n");
}

/** Warning shown to the user. */
export function buildWarning(o: Outcome, policy: UnverifiedPolicy, total: number): string {
	const failed = o.missing.length + o.unsupported.length;
	const shownUnverified = policy === "pass" ? [] : policy === "agent" ? o.needLogin : o.unverified;
	const head =
		failed > 0
			? `pi-hallucination-guard: ${failed} of ${total} cited URL(s) failed verification`
			: `pi-hallucination-guard: ${shownUnverified.length} of ${total} cited URL(s) could not be verified`;
	return [
		head,
		...o.missing.map((f) => `✗ ${f.url} — ${f.reason}`),
		...o.unsupported.map((f) => `✗ ${f.url} — ${f.reason}`),
		...shownUnverified.map((f) => `? ${f.url} — ${f.reason}`),
	].join("\n");
}

/** One-line result for the status bar. */
export function buildStatus(report: CheckReport): string {
	const o = classify(report.findings);
	const bits = [`${o.ok.length} ok`];
	if (o.missing.length) bits.push(`${o.missing.length} missing`);
	if (o.unsupported.length) bits.push(`${o.unsupported.length} unsupported`);
	if (o.unverified.length) bits.push(`${o.unverified.length} unverified`);
	return `citations: ${bits.join(", ")} (${(report.ms / 1000).toFixed(1)}s)`;
}

/** Full per-URL report for `/citation-guard check`. */
export function buildFullReport(report: CheckReport): string {
	if (report.findings.length === 0) return "pi-hallucination-guard: no URLs to check in the last answer";
	const mark = { ok: "✓", missing: "✗", unsupported: "✗", unverified: "?" } as const;
	return [
		`pi-hallucination-guard: ${buildStatus(report)}`,
		...report.findings.map((f) => {
			const g = f.grounding ? ` · ${f.grounding.verdict.toLowerCase()}` : "";
			return `${mark[f.status]} ${f.url} — ${f.reason} [${f.evidence.via}${g}]`;
		}),
		...report.skipped.map((s) => `- ${s.url} — skipped (${s.reason})`),
	].join("\n");
}
