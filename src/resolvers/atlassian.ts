/**
 * Jira and Confluence resolver (Cloud and Server / Data Center) over their REST APIs.
 *
 * Credentials are only ever sent to hosts listed in `atlassian.sites`. Other hosts are
 * queried anonymously, which works for public instances and reports "login required" otherwise.
 */

import { htmlToText } from "../text.ts";
import type { AtlassianSite, Evidence } from "../types.ts";
import { type HttpOptions, httpGet, MAX_TEXT_CHARS, type RawResponse } from "./http.ts";

export type AtlassianTarget =
	| { product: "jira"; base: string; kind: "issue"; key: string }
	| { product: "jira"; base: string; kind: "project"; key: string }
	| { product: "confluence"; base: string; kind: "page"; id: string; space?: string }
	| { product: "confluence"; base: string; kind: "title"; space: string; title: string }
	| { product: "confluence"; base: string; kind: "space"; space: string };

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]{1,19}$/;

/** Decodes the id behind a Confluence tiny link (`/x/AbCd`): base64url of the little-endian page id. */
export function decodeTinyLink(code: string): string | undefined {
	if (!/^[A-Za-z0-9_-]{2,11}$/.test(code)) return undefined;
	const b64 = code.replace(/-/g, "/").replace(/_/g, "+").padEnd(11, "A");
	const buf = Buffer.from(`${b64}=`, "base64");
	if (buf.length < 8) return undefined;
	const id = buf.readBigUInt64LE(0);
	return id > 0n ? id.toString() : undefined;
}

function safeDecode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

/**
 * Recognises Jira / Confluence URL shapes. `knownHost` (an `*.atlassian.net` or configured host)
 * enables the shapes that are too generic to guess on arbitrary sites.
 */
export function parseAtlassianUrl(u: URL, knownHost: boolean): AtlassianTarget | undefined {
	const path = u.pathname.replace(/\/+$/, "");
	const origin = u.origin;
	const q = u.searchParams;
	const cloud = /\.atlassian\.net$/i.test(u.hostname);

	// --- Confluence -----------------------------------------------------------
	// Pages: …/pages/<id>/Title. Blog posts: …/blog/<yyyy>/<mm>/<dd>/<id>/Title.
	let m = /^(.*?)\/spaces\/([^/]+)\/(?:pages|blog\/\d{4}\/\d{1,2}\/\d{1,2})\/(\d+)(?:\/.*)?$/.exec(path);
	if (m && (knownHost || m[1]!.endsWith("/wiki") || /confluence/i.test(m[1]!) || /wiki|confluence/i.test(u.hostname))) {
		return { product: "confluence", base: origin + m[1]!, kind: "page", id: m[3]!, space: safeDecode(m[2]!) };
	}
	m = /^(.*?)\/pages\/(?:viewpage|releaseview|viewpreviousversions|diffpagesbyversion)\.action$/.exec(path);
	if (m) {
		const id = q.get("pageId");
		if (id && /^\d+$/.test(id)) return { product: "confluence", base: origin + m[1]!, kind: "page", id };
		const space = q.get("spaceKey");
		const title = q.get("title");
		if (space && title) return { product: "confluence", base: origin + m[1]!, kind: "title", space, title };
	}
	m = /^(.*?)\/display\/([^/]+)(?:\/([^/]+))?$/.exec(path);
	if (m && (knownHost || /wiki|confluence/i.test(u.hostname + m[1]!))) {
		const space = safeDecode(m[2]!);
		if (!m[3]) return { product: "confluence", base: origin + m[1]!, kind: "space", space };
		return { product: "confluence", base: origin + m[1]!, kind: "title", space, title: safeDecode(m[3].replace(/\+/g, " ")) };
	}
	m = /^(.*?)\/x\/([A-Za-z0-9_-]+)$/.exec(path);
	if (m && (knownHost || m[1]!.endsWith("/wiki") || /confluence/i.test(m[1]!))) {
		// On a Jira-only cloud site `/x/` does not exist; on Confluence Cloud it lives under /wiki.
		if (!(cloud && !m[1]!.endsWith("/wiki"))) {
			const id = decodeTinyLink(m[2]!);
			if (id) return { product: "confluence", base: origin + m[1]!, kind: "page", id };
		}
	}
	m = /^(.*?\/wiki)\/spaces\/([^/]+)(?:\/overview)?$/.exec(path);
	if (m) return { product: "confluence", base: origin + m[1]!, kind: "space", space: safeDecode(m[2]!) };

	// --- Jira -----------------------------------------------------------------
	m = /^(.*?)\/browse\/([^/]+)$/.exec(path);
	if (m) {
		const key = m[2]!.toUpperCase();
		if (ISSUE_KEY.test(key)) return { product: "jira", base: origin + m[1]!, kind: "issue", key };
		if (knownHost && PROJECT_KEY.test(key)) return { product: "jira", base: origin + m[1]!, kind: "project", key };
	}
	const selected = q.get("selectedIssue");
	if (selected && ISSUE_KEY.test(selected) && (knownHost || /jira/i.test(u.hostname + path))) {
		const prefix = /^(.*?)\/(?:secure|jira\/software|jira\/core|jira\/servicedesk|projects|issues)\b/.exec(path);
		return { product: "jira", base: origin + (prefix ? prefix[1]! : ""), kind: "issue", key: selected.toUpperCase() };
	}
	m = /^(.*?)\/(?:projects\/[^/]+\/issues|issues)\/([^/]+)$/.exec(path);
	if (m && ISSUE_KEY.test(m[2]!) && (knownHost || /jira/i.test(u.hostname + m[1]!))) {
		return { product: "jira", base: origin + m[1]!.replace(/\/jira\/software(?:\/c)?$/, ""), kind: "issue", key: m[2]!.toUpperCase() };
	}
	return undefined;
}

export interface AtlassianResolverOptions {
	sites: readonly AtlassianSite[];
	http: Omit<HttpOptions, "signal">;
	env?: NodeJS.ProcessEnv;
}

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

/** Flattens Atlassian Document Format (Jira Cloud v3 bodies) to text. Plain strings pass through. */
export function adfToText(node: unknown): string {
	if (typeof node === "string") return node;
	const n = asObj(node);
	if (typeof n.text === "string") return n.text;
	if (!Array.isArray(n.content)) return "";
	const inner = n.content.map(adfToText).join(n.type === "paragraph" || n.type === "text" ? "" : "\n");
	return inner;
}

export class AtlassianResolver {
	private readonly env: NodeJS.ProcessEnv;
	private readonly o: AtlassianResolverOptions;

	constructor(o: AtlassianResolverOptions) {
		this.o = o;
		this.env = o.env ?? process.env;
	}

	/** The configured site for a host name (whatever its port). */
	site(hostname: string): AtlassianSite | undefined {
		const h = hostname.toLowerCase();
		return this.o.sites.find((s) => s.host === h || s.host.startsWith(`${h}:`));
	}

	/** The token of a configured site, when its environment variable is set. */
	tokenFor(site: AtlassianSite): string | undefined {
		return (site.tokenEnv ? this.env[site.tokenEnv]?.trim() : undefined) || undefined;
	}

	/**
	 * Authorization header for a request to `u`, or `undefined` (anonymous). The token goes only to
	 * the configured host on the configured port, and only over https (plain http is accepted for
	 * loopback, where nothing leaves the machine).
	 */
	authHeader(u: URL): string | undefined {
		const site = this.o.sites.find((s) => s.host === u.host.toLowerCase());
		if (!site) return undefined;
		const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
		if (u.protocol !== "https:" && !loopback) return undefined;
		const token = this.tokenFor(site);
		if (!token) return undefined;
		return site.email ? `Basic ${Buffer.from(`${site.email}:${token}`).toString("base64")}` : `Bearer ${token}`;
	}

	isKnownHost(host: string): boolean {
		return /\.atlassian\.net$/i.test(host) || this.site(host) !== undefined;
	}

	/** Returns `undefined` when the URL is not a Jira / Confluence URL, or the host turns out not to be one. */
	async resolve(u: URL, opts: { signal: AbortSignal; wantContent: boolean }): Promise<Evidence | undefined> {
		const target = parseAtlassianUrl(u, this.isKnownHost(u.hostname));
		if (!target) return undefined;
		const auth = this.authHeader(u);
		const url = u.href;
		const get = (endpoint: string): Promise<RawResponse> =>
			httpGet(`${target.base}${endpoint}`, {
				...this.o.http,
				signal: opts.signal,
				readBody: true,
				headers: { accept: "application/json", ...(auth ? { authorization: auth } : {}) },
			});
		const enc = encodeURIComponent;
		try {
			if (target.product === "jira") {
				if (target.kind === "project") {
					const r = await get(`/rest/api/2/project/${enc(target.key)}`);
					return this.finish(url, "jira", r, !!auth, undefined, (j) => ({
						title: `Jira project ${str(j.key)}: ${str(j.name)}`,
						text: `Jira project ${str(j.key)}: ${str(j.name)}\n${str(j.description)}`,
					}));
				}
				const fields = "summary,status,issuetype,resolution,priority,labels,fixVersions,versions,components,assignee,reporter,created,updated,resolutiondate,description,comment";
				const r = await get(`/rest/api/2/issue/${enc(target.key)}?fields=${fields}`);
				const projectKey = target.key.slice(0, target.key.lastIndexOf("-"));
				return this.finish(
					url,
					"jira",
					r,
					!!auth,
					() => get(`/rest/api/2/project/${enc(projectKey)}`),
					(j) => renderIssue(j),
				);
			}

			const expand = opts.wantContent ? "body.storage,space,version" : "space";
			if (target.kind === "page") {
				const r = await get(`/rest/api/content/${enc(target.id)}?expand=${expand}`);
				const space = target.space;
				return this.finish(url, "confluence", r, !!auth, space ? () => get(`/rest/api/space/${enc(space)}`) : undefined, renderPage);
			}
			if (target.kind === "space") {
				const r = await get(`/rest/api/space/${enc(target.space)}?expand=description.plain`);
				return this.finish(url, "confluence", r, !!auth, undefined, (j) => ({
					title: `Confluence space ${str(j.key)}: ${str(j.name)}`,
					text: `Confluence space ${str(j.key)}: ${str(j.name)}\n${str(asObj(asObj(j.description).plain).value)}`,
				}));
			}
			const r = await get(`/rest/api/content?spaceKey=${enc(target.space)}&title=${enc(target.title)}&expand=${expand}&limit=1`);
			if (r.status === 200) {
				const results = asObj(parseJson(r.body)).results;
				if (!Array.isArray(results)) return undefined; // Not a Confluence API answer.
				if (results.length === 0) {
					// An empty list means "no such page" only if we can see the space at all.
					const visible = auth ? true : (await get(`/rest/api/space/${enc(target.space)}`)).status === 200;
					return visible
						? { url, existence: "missing", via: "confluence", status: 404, detail: `no page titled "${target.title}" in space ${target.space}` }
						: { url, existence: "unknown", via: "confluence", detail: "login required (space is not public)", authRequired: true };
				}
				const page = renderPage(asObj(results[0]));
				return { url, existence: "exists", via: "confluence", status: 200, detail: "Confluence API 200", title: page.title, ...(page.text ? { text: page.text.slice(0, MAX_TEXT_CHARS) } : {}) };
			}
			return this.finish(url, "confluence", r, !!auth, undefined, renderPage);
		} catch (err) {
			if (opts.signal.aborted) return { url, existence: "unknown", via: target.product, detail: "aborted" };
			// Could not reach the API: let the generic resolvers decide.
			return undefined;
		}
	}

	private async finish(
		url: string,
		via: "jira" | "confluence",
		r: RawResponse,
		authenticated: boolean,
		/** Looks up the container (project / space). A visible container makes an anonymous 404 trustworthy. */
		probe: (() => Promise<RawResponse>) | undefined,
		render: (j: Json) => { title: string; text: string; partial?: boolean; kind?: Evidence["kind"] },
	): Promise<Evidence | undefined> {
		const name = via === "jira" ? "Jira" : "Confluence";
		const json = parseJson(r.body);
		if (r.status === 200) {
			if (json === undefined) return undefined; // HTML answer: this host is not what the URL shape suggested.
			const page = render(asObj(json));
			return {
				url,
				existence: "exists",
				via,
				status: 200,
				detail: `${name} API 200`,
				...(page.title ? { title: page.title } : {}),
				...(page.kind ? { kind: page.kind } : {}),
				...(page.text ? { text: page.text.slice(0, MAX_TEXT_CHARS) } : {}),
				...(page.partial || page.text.length > MAX_TEXT_CHARS ? { partial: true } : {}),
			};
		}
		if (r.status === 401 || r.status === 403 || r.status === 404) {
			if (r.status === 404 && json === undefined && !/json/i.test(r.contentType)) return undefined;
			if (authenticated) {
				if (r.status === 404) return { url, existence: "missing", via, status: 404, detail: `${name} API 404` };
				return { url, existence: "unknown", via, status: r.status, detail: `no access (${name} API ${r.status})`, authRequired: true };
			}
			// Anonymous: Jira and Confluence answer 401 / 404 both for "no such item" and for "not for you".
			// When the project / space itself is public, the item is simply not there.
			if (probe) {
				try {
					if ((await probe()).status === 200) {
						return { url, existence: "missing", via, status: 404, detail: `not found in the public ${via === "jira" ? "project" : "space"} (${name} API ${r.status})` };
					}
				} catch {
					// fall through
				}
			}
			return { url, existence: "unknown", via, status: r.status, detail: `login required (${name} API ${r.status} for an anonymous request)`, authRequired: true };
		}
		return { url, existence: "unknown", via, status: r.status, detail: `${name} API ${r.status}` };
	}
}

const MAX_COMMENTS = 30;

function renderIssue(j: Json): { title: string; text: string; partial?: boolean; kind: "issue" } {
	const f = asObj(j.fields);
	const name = (v: unknown) => str(asObj(v).name) || str(asObj(v).displayName);
	const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : name(x))).filter(Boolean).join(", ") : "");
	const comments = asObj(f.comment).comments;
	const meta = [
		`Type: ${name(f.issuetype)}`,
		`Status: ${name(f.status)}`,
		f.resolution ? `Resolution: ${name(f.resolution)}` : "Resolution: Unresolved",
		`Priority: ${name(f.priority)}`,
		`Assignee: ${name(f.assignee) || "Unassigned"}`,
		`Reporter: ${name(f.reporter)}`,
		`Created: ${str(f.created)}`,
		`Updated: ${str(f.updated)}`,
		f.resolutiondate ? `Resolved: ${str(f.resolutiondate)}` : "",
		list(f.fixVersions) ? `Fix versions: ${list(f.fixVersions)}` : "",
		list(f.versions) ? `Affects versions: ${list(f.versions)}` : "",
		list(f.components) ? `Components: ${list(f.components)}` : "",
		list(f.labels) ? `Labels: ${list(f.labels)}` : "",
	].filter(Boolean);
	const parts = [`Jira issue ${str(j.key)}: ${str(f.summary)}`, meta.join(" · "), "", "Description:", adfToText(f.description) || "(none)"];
	if (Array.isArray(comments)) {
		for (const c of comments.slice(0, MAX_COMMENTS)) {
			const co = asObj(c);
			parts.push("", `Comment by ${name(co.author)} (${str(co.created)}):`, adfToText(co.body));
		}
	}
	const total = Number(asObj(f.comment).total ?? (Array.isArray(comments) ? comments.length : 0));
	const shown = Array.isArray(comments) ? Math.min(comments.length, MAX_COMMENTS) : 0;
	return { title: `${str(j.key)}: ${str(f.summary)}`, text: parts.join("\n"), kind: "issue", ...(total > shown ? { partial: true } : {}) };
}

function renderPage(j: Json): { title: string; text: string } {
	const storage = str(asObj(asObj(j.body).storage).value);
	const space = asObj(j.space);
	const body = storage ? htmlToText(`<body>${storage}</body>`).text : "";
	const head = `Confluence page: ${str(j.title)}${str(space.key) ? ` (space ${str(space.key)}${str(space.name) ? ` — ${str(space.name)}` : ""})` : ""}`;
	return { title: str(j.title), text: body ? `${head}\n\n${body}` : head };
}
