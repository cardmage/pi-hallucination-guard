/**
 * Public APIs of well-known sites whose web pages cannot be checked with a plain GET:
 * npm and Stack Exchange answer bots with 403, YouTube answers 200 for videos that do not exist.
 */

import { htmlToText } from "../text.ts";
import type { Evidence } from "../types.ts";
import { type HttpOptions, httpGet, MAX_TEXT_CHARS } from "./http.ts";

type Json = Record<string, unknown>;
function asObj(v: unknown): Json {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}
function str(v: unknown): string {
	return typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "";
}
function parseJson(body: string | undefined): unknown {
	if (!body) return undefined;
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

const STACK_SITES: Record<string, string> = {
	"stackoverflow.com": "stackoverflow",
	"superuser.com": "superuser",
	"serverfault.com": "serverfault",
	"askubuntu.com": "askubuntu",
	"mathoverflow.net": "mathoverflow",
};

export type KnownTarget =
	| { site: "npm"; name: string; version?: string }
	| { site: "stack"; api: string; kind: "questions" | "answers"; id: string }
	| { site: "youtube"; id: string };

export function parseKnownUrl(u: URL): KnownTarget | undefined {
	const host = u.hostname.toLowerCase().replace(/^www\./, "");
	const segs = u.pathname.split("/").filter(Boolean);
	if (host === "npmjs.com" && segs[0] === "package" && segs[1]) {
		const scoped = segs[1].startsWith("@") && segs[2];
		const name = scoped ? `${segs[1]}/${segs[2]}` : segs[1];
		const rest = segs.slice(scoped ? 3 : 2);
		return { site: "npm", name: decodeURIComponent(name), ...(rest[0] === "v" && rest[1] ? { version: rest[1] } : {}) };
	}
	const stack = STACK_SITES[host] ?? (/^([a-z0-9-]+)\.stackexchange\.com$/.exec(host)?.[1] as string | undefined);
	if (stack && stack !== "api" && segs[1] && /^\d+$/.test(segs[1])) {
		if (segs[0] === "questions" || segs[0] === "q") {
			// /questions/<q>/<slug>/<answer-id> points at one answer; the question is still what the page shows.
			return { site: "stack", api: stack, kind: "questions", id: segs[1] };
		}
		if (segs[0] === "a") return { site: "stack", api: stack, kind: "answers", id: segs[1] };
	}
	if (host === "youtu.be" && segs[0] && /^[\w-]{11}$/.test(segs[0])) return { site: "youtube", id: segs[0] };
	if (host === "youtube.com" || host === "m.youtube.com") {
		const id = segs[0] === "watch" ? u.searchParams.get("v") : segs[0] === "shorts" || segs[0] === "embed" || segs[0] === "live" ? segs[1] : undefined;
		if (id && /^[\w-]{11}$/.test(id)) return { site: "youtube", id };
	}
	return undefined;
}

/** Returns `undefined` when the URL is not covered or the API gave no usable answer (plain HTTP then decides). */
export async function resolveKnown(u: URL, http: Omit<HttpOptions, "signal">, opts: { signal: AbortSignal; wantContent: boolean }): Promise<Evidence | undefined> {
	const t = parseKnownUrl(u);
	if (!t) return undefined;
	const url = u.href;
	const get = (api: string) => httpGet(api, { ...http, signal: opts.signal, readBody: true, headers: { accept: "application/json" } });
	try {
		if (t.site === "npm") {
			const r = await get(`https://registry.npmjs.org/${t.name.replace("/", "%2F")}/${encodeURIComponent(t.version ?? "latest")}`);
			if (r.status === 404) return { url, existence: "missing", via: "http", status: 404, detail: "npm registry 404" };
			const j = asObj(parseJson(r.body));
			if (r.status !== 200 || !j.name) return undefined;
			return {
				url,
				existence: "exists",
				via: "http",
				status: 200,
				detail: "npm registry 200",
				// The registry entry is not the package page: the README is often missing from it.
				partial: true,
				title: `${str(j.name)} - npm`,
				text: [
					`npm package ${str(j.name)}, ${t.version ? "version" : "latest version"} ${str(j.version)}`,
					str(j.description),
					`License: ${str(j.license)} · Homepage: ${str(j.homepage)} · Repository: ${str(asObj(j.repository).url)}`,
					Array.isArray(j.keywords) ? `Keywords: ${j.keywords.join(", ")}` : "",
					`Dependencies: ${Object.keys(asObj(j.dependencies)).join(", ") || "none"}`,
					j.engines ? `Engines: ${JSON.stringify(j.engines)}` : "",
					str(j.readme),
				]
					.filter(Boolean)
					.join("\n")
					.slice(0, MAX_TEXT_CHARS),
			};
		}

		if (t.site === "youtube") {
			const r = await get(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${t.id}`)}`);
			if (r.status === 400 || r.status === 404) return { url, existence: "missing", via: "http", status: 404, detail: "YouTube: no such video" };
			const j = asObj(parseJson(r.body));
			if (r.status !== 200 || !j.title) return undefined;
			// Only the title is known, which is too little to judge a statement against: no `text`.
			return { url, existence: "exists", via: "http", status: 200, detail: "YouTube oEmbed 200", title: `${str(j.title)} — ${str(j.author_name)} (YouTube)` };
		}

		const base = `https://api.stackexchange.com/2.3/${t.kind}/${t.id}`;
		const q = `site=${t.api}&filter=withbody`;
		const [main, answers] = await Promise.all([
			get(`${base}?${q}`),
			opts.wantContent && t.kind === "questions" ? get(`${base}/answers?${q}&sort=votes&order=desc&pagesize=5`) : undefined,
		]);
		const j = asObj(parseJson(main.body));
		if (main.status !== 200 || !Array.isArray(j.items)) return undefined; // quota or outage
		const item = asObj(j.items[0]);
		if (j.items.length === 0) return { url, existence: "missing", via: "http", status: 404, detail: `Stack Exchange API: no such ${t.kind === "questions" ? "question" : "answer"}` };
		const body = (html: unknown) => htmlToText(`<body>${str(html)}</body>`).text;
		const answerItems = answers?.status === 200 ? asObj(parseJson(answers.body)).items : undefined;
		const parts = [
			t.kind === "questions" ? `Question: ${htmlToText(`<title>${str(item.title)}</title>`).title}` : `Answer ${t.id}`,
			`Score: ${str(item.score)}${Array.isArray(item.tags) ? ` · Tags: ${item.tags.join(", ")}` : ""}${item.is_answered !== undefined ? ` · Answered: ${str(item.is_answered)}` : ""}`,
			"",
			body(item.body),
		];
		if (Array.isArray(answerItems)) {
			for (const a of answerItems) {
				const ao = asObj(a);
				parts.push("", `Answer (score ${str(ao.score)}${ao.is_accepted ? ", accepted" : ""}):`, body(ao.body));
			}
		}
		return {
			url,
			existence: "exists",
			via: "http",
			status: 200,
			detail: "Stack Exchange API 200",
			// Comments and the lower-voted answers are not included.
			partial: true,
			...(item.title ? { title: htmlToText(`<title>${str(item.title)}</title>`).title } : {}),
			text: parts.join("\n").slice(0, MAX_TEXT_CHARS),
		};
	} catch {
		return undefined;
	}
}
