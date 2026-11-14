/** Plain HTTP resolver: one GET, mapped to exists / missing / unknown, with the page text when wanted. */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { type Dispatcher, fetch } from "undici";
import { maskCredentialsInText } from "../dispatcher.ts";
import { isPrivateOrLocal } from "../filter.ts";
import { htmlToText } from "../text.ts";
import type { Evidence, Existence } from "../types.ts";

export const DEFAULT_USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

/** Raw bytes read from a page. Enough for long documentation pages; the rest is cut. */
const MAX_BODY_BYTES = 3 * 1024 * 1024;
/** A scripted page with less text than this is treated as a shell that renders its content client-side. */
const SHELL_MAX_CHARS = 2000;
/** Readable text kept per page. */
export const MAX_TEXT_CHARS = 400_000;

export interface HttpOptions {
	dispatcher?: Dispatcher;
	timeoutMs: number;
	userAgent?: string | null;
	/** A proxy may be in use: DNS failures for other hosts are proxy problems, not missing pages. */
	proxyConfigured?: boolean;
	signal?: AbortSignal;
	/**
	 * Turns on the private-network check: hosts on a private network are only contacted when this
	 * returns true for them. Absent = no check (fixed API hosts, tests).
	 */
	allowPrivate?: (hostname: string) => boolean;
}

export type HttpErrorKind = "dns" | "timeout" | "tls" | "proxy" | "network" | "aborted";

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

const TLS_CODES = new Set([
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"CERT_UNTRUSTED",
	"CERT_REVOKED",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"ERR_SSL_WRONG_VERSION_NUMBER",
	"EPROTO",
]);

const TIMEOUT_CODES = new Set(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT", "ESOCKETTIMEDOUT"]);

interface ErrorInfo {
	codes: string[];
	messages: string[];
	hostnames: string[];
	names: string[];
}

function walkError(err: unknown): ErrorInfo {
	const info: ErrorInfo = { codes: [], messages: [], hostnames: [], names: [] };
	let cur: unknown = err;
	for (let depth = 0; cur && depth < 8; depth++) {
		const e = cur as { code?: unknown; message?: unknown; hostname?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
		if (typeof e.code === "string") info.codes.push(e.code);
		if (typeof e.message === "string") info.messages.push(e.message);
		if (typeof e.hostname === "string") info.hostnames.push(e.hostname.toLowerCase());
		if (typeof e.name === "string") info.names.push(e.name);
		if (Array.isArray(e.errors)) {
			for (const sub of e.errors) {
				const s = walkError(sub);
				info.codes.push(...s.codes);
				info.messages.push(...s.messages);
				info.hostnames.push(...s.hostnames);
			}
		}
		cur = e.cause;
	}
	return info;
}

/**
 * Maps a fetch error to an existence verdict.
 * - `ENOTFOUND` for the target host → missing (the domain does not exist)
 * - everything else (timeouts, TLS, proxy, resets, temporary DNS failure) → unknown
 */
export function classifyError(
	err: unknown,
	targetHost: string,
	proxyConfigured = false,
): { existence: Existence; kind: HttpErrorKind; detail: string } {
	const info = walkError(err);
	const message = maskCredentialsInText([...new Set(info.messages.filter((m) => m && m !== "fetch failed"))].join(": ") || String(err));
	const has = (set: Set<string>) => info.codes.some((c) => set.has(c));

	// Before the abort check: undici reports failed CONNECT tunnels as RequestAbortedError (name "AbortError").
	if (info.messages.some((m) => /proxy/i.test(m)) || info.codes.includes("UND_ERR_PRX_TLS")) {
		return { existence: "unknown", kind: "proxy", detail: message };
	}
	if (info.names.includes("AbortError") || info.names.includes("TimeoutError") || has(TIMEOUT_CODES)) {
		const timeout = info.names.includes("TimeoutError") || has(TIMEOUT_CODES);
		return { existence: "unknown", kind: timeout ? "timeout" : "aborted", detail: timeout ? "timeout" : "aborted" };
	}
	if (info.codes.includes("ENOTFOUND")) {
		const host = targetHost.toLowerCase();
		// With a proxy, an unresolvable host may be the proxy itself.
		const aboutTarget = info.hostnames.length === 0 ? !proxyConfigured : info.hostnames.includes(host);
		if (aboutTarget) return { existence: "missing", kind: "dns", detail: `DNS: host not found (${host})` };
		return { existence: "unknown", kind: "proxy", detail: message };
	}
	if (has(TLS_CODES) || info.messages.some((m) => /certificate|SSL routines|TLS/i.test(m))) {
		return { existence: "unknown", kind: "tls", detail: message };
	}
	if (proxyConfigured && info.codes.some((c) => c === "ECONNREFUSED" || c === "ECONNRESET" || c === "UND_ERR_SOCKET")) {
		return { existence: "unknown", kind: "proxy", detail: message };
	}
	if (info.codes.includes("EAI_AGAIN")) {
		return { existence: "unknown", kind: "dns", detail: `DNS temporarily unavailable (${targetHost})` };
	}
	return { existence: "unknown", kind: "network", detail: message };
}

// ---------------------------------------------------------------------------
// Login detection
// ---------------------------------------------------------------------------

const IDP_HOSTS =
	/(^|\.)(login\.microsoftonline\.com|login\.live\.com|accounts\.google\.com|id\.atlassian\.com|auth\.atlassian\.com|okta\.com|oktapreview\.com|onelogin\.com|auth0\.com|pingidentity\.com|duosecurity\.com)$/i;
const AUTH_HOST_LABEL = /^(login|signin|sso|auth|idp|adfs|accounts?|id|cas|keycloak|iam)\d*\./i;
const AUTH_PATH = /(^|\/)(login|log-in|signin|sign-in|sign_in|sso|saml2?|oauth2?|authorize|authenticate|adfs|cas|openid-connect)(\/|\.|$)|login\.(action|jsp|aspx|php)|\/users\/sign_in/i;
const RETURN_PARAM = /[?&](os_destination|return_to|returnto|returnurl|return_url|redirect_uri|redirect_url|redirect|next|continue|relaystate|samlrequest|destination|back_to|goto)=/i;

/** True when following `original` ended on a sign-in page instead of the content. */
export function isLoginRedirect(original: URL, final: URL): boolean {
	if (original.href === final.href) return false;
	const sameHost = original.hostname.toLowerCase() === final.hostname.toLowerCase();
	const originalIsAuth = AUTH_PATH.test(original.pathname);
	if (!sameHost && (IDP_HOSTS.test(final.hostname) || AUTH_HOST_LABEL.test(final.hostname))) return true;
	if (AUTH_PATH.test(final.pathname) && !originalIsAuth) return true;
	if (RETURN_PARAM.test(final.search) && !RETURN_PARAM.test(original.search) && !originalIsAuth) {
		// A return parameter alone is weak; require that it points back at where we came from.
		const target = decodeURIComponent(final.search).toLowerCase();
		return target.includes(original.pathname.toLowerCase()) && original.pathname.length > 1;
	}
	return false;
}

const SOFT_404_TITLE = /\b(404|page not found|not found|doesn['’]t exist|does not exist|no longer available)\b|페이지를 찾을 수 없|찾을 수 없습니다|존재하지 않는/i;

/** A short page whose title says "not found", served with HTTP 200. */
export function isSoft404(title: string, text: string): boolean {
	return text.length < 600 && SOFT_404_TITLE.test(title);
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

export interface RawResponse {
	status: number;
	finalUrl: string;
	contentType: string;
	headers: { get(name: string): string | null };
	/** Decoded body, when it was read (textual responses only). */
	body?: string;
	/** The body is incomplete: it hit the size limit, or the connection stalled / was aborted. */
	cut?: "size" | "error";
}

function isTextual(ct: string): boolean {
	return ct === "" || /text\/|application\/(json|xml|xhtml\+xml|javascript|x-ndjson)|\+json|\+xml/i.test(ct);
}

async function readBounded(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<{ buf: Buffer; cut: "no" | "size" | "error" }> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let cut: "no" | "size" | "error" = "size";
	try {
		while (total < maxBytes) {
			const { done, value } = await reader.read();
			if (done || !value) {
				cut = "no";
				break;
			}
			const take = total + value.byteLength > maxBytes ? value.subarray(0, maxBytes - total) : value;
			chunks.push(take);
			total += take.byteLength;
		}
	} catch {
		// Keep what arrived before a mid-stream error (a stalled body, an abort).
		cut = "error";
	} finally {
		reader.cancel().catch(() => {});
	}
	return { buf: Buffer.concat(chunks), cut };
}

/** Decodes a body using the charset of the content type, a `<meta>` tag, or UTF-8. */
export function decodeBody(buf: Buffer, contentType: string): string {
	let charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
	if (!charset) {
		const head = buf.subarray(0, 2048).toString("latin1");
		charset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1];
	}
	if (charset && !/^utf-?8$/i.test(charset)) {
		try {
			return new TextDecoder(charset).decode(buf);
		} catch {
			// Unknown label: fall through to UTF-8.
		}
	}
	return buf.toString("utf8");
}

/** Thrown when a request (or one of its redirects) would reach a host on a private network. */
export class BlockedHostError extends Error {
	constructor(host: string, why: string) {
		super(`not followed: ${host} ${why}`);
		this.name = "BlockedHostError";
	}
}

/**
 * URLs come from model output, and a public page may redirect anywhere. With `allowPrivate` set,
 * neither the URL nor any redirect hop may name or resolve to a private / loopback address unless
 * the callback admits the host. (A name that changes its address between this lookup and the
 * connection is not caught; behind a proxy the proxy resolves names and is the boundary.)
 */
async function assertReachable(u: URL, opts: HttpOptions): Promise<void> {
	if (!opts.allowPrivate) return;
	const host = u.hostname.replace(/^\[|\]$/g, "");
	if (opts.allowPrivate(host)) return;
	if (isPrivateOrLocal(host)) throw new BlockedHostError(host, "is a private host");
	if (opts.proxyConfigured || isIP(host) !== 0) return;
	let addresses: { address: string }[];
	try {
		addresses = await lookup(host, { all: true });
	} catch {
		return; // The request itself reports DNS problems.
	}
	if (addresses.some((a) => isPrivateOrLocal(a.address))) throw new BlockedHostError(host, "resolves to a private address");
}

const MAX_REDIRECTS = 8;

/**
 * One GET, following redirects itself so that every hop is checked. Reads the body (bounded) only
 * when `readBody` is set and the response is textual.
 * Throws on network errors; classify them with {@link classifyError}.
 */
export async function httpGet(
	url: string,
	opts: HttpOptions & { headers?: Record<string, string>; readBody?: boolean; maxBytes?: number },
): Promise<RawResponse> {
	const timeout = AbortSignal.timeout(opts.timeoutMs);
	const outer = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
	const controller = new AbortController();
	const onAbort = () => controller.abort(outer.reason);
	if (outer.aborted) controller.abort(outer.reason);
	else outer.addEventListener("abort", onAbort, { once: true });
	try {
		let current = new URL(url);
		const origin = current.origin;
		for (let hop = 0; ; hop++) {
			await assertReachable(current, opts);
			// Credentials are for the host they were configured for, not for wherever it redirects to.
			const { authorization: auth, ...plain } = opts.headers ?? {};
			const res = await fetch(current.href, {
				method: "GET",
				redirect: "manual",
				signal: controller.signal,
				dispatcher: opts.dispatcher,
				headers: {
					"user-agent": opts.userAgent || DEFAULT_USER_AGENT,
					accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
					"accept-language": "en-US,en;q=0.9,ko;q=0.8",
					...plain,
					...(auth && current.origin === origin ? { authorization: auth } : {}),
				},
			});
			const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
			if (location && hop < MAX_REDIRECTS) {
				let next: URL | undefined;
				try {
					next = new URL(location, current);
				} catch {
					next = undefined;
				}
				if (next && (next.protocol === "http:" || next.protocol === "https:")) {
					res.body?.cancel().catch(() => {});
					current = next;
					continue;
				}
			}
			const contentType = res.headers.get("content-type") ?? "";
			let body: string | undefined;
			let cut: "no" | "size" | "error" = "no";
			if (opts.readBody && res.body && isTextual(contentType)) {
				const read = await readBounded(res.body as ReadableStream<Uint8Array>, opts.maxBytes ?? MAX_BODY_BYTES);
				body = decodeBody(read.buf, contentType);
				cut = read.cut;
			} else if (res.body) {
				res.body.cancel().catch(() => {});
			}
			return {
				status: res.status,
				finalUrl: current.href,
				contentType,
				headers: res.headers,
				...(body !== undefined ? { body } : {}),
				...(cut !== "no" ? { cut } : {}),
			};
		}
	} catch (err) {
		// Report our own timeout as such; undici only says "aborted".
		throw timeout.aborted && !opts.signal?.aborted ? timeout.reason : err;
	} finally {
		outer.removeEventListener("abort", onAbort);
	}
}

let dnsCheck: { at: number; ok: Promise<boolean> } | undefined;

/**
 * "Host not found" proves that a domain does not exist only while name resolution works at all:
 * offline, or on a network without outside DNS, every host is "not found".
 */
function dnsWorks(): Promise<boolean> {
	if (!dnsCheck || Date.now() - dnsCheck.at > 30_000) {
		dnsCheck = {
			at: Date.now(),
			ok: lookup("example.com").then(
				() => true,
				() => false,
			),
		};
	}
	return dnsCheck.ok;
}

/** Maps a final HTTP status to an existence verdict. */
export function classifyStatus(status: number): Existence {
	if (status >= 200 && status < 400) return "exists";
	if (status === 404 || status === 410) return "missing";
	return "unknown";
}

/** Resolves a URL over plain HTTP. Never throws. */
export async function resolveHttp(url: string, opts: HttpOptions & { wantContent: boolean }): Promise<Evidence> {
	let target: URL;
	try {
		target = new URL(url);
	} catch {
		return { url, existence: "unknown", via: "http", detail: "invalid URL" };
	}
	const host = target.hostname.replace(/^\[|\]$/g, "");
	let res: RawResponse;
	try {
		res = await httpGet(url, { ...opts, readBody: opts.wantContent });
	} catch (err) {
		if (err instanceof BlockedHostError) return { url, existence: "unknown", via: "http", detail: err.message };
		const c = classifyError(err, host, opts.proxyConfigured);
		if (c.kind === "dns" && c.existence === "missing") {
			if (!(await dnsWorks())) return { url, existence: "unknown", via: "http", detail: "DNS is not available", transient: true };
			// Not kept for the session: a VPN that comes up later changes the answer.
			return { url, existence: "missing", via: "http", detail: c.detail, transient: true };
		}
		return { url, existence: c.existence, via: "http", detail: c.detail };
	}

	const base: Evidence = { url, existence: classifyStatus(res.status), via: "http", detail: `HTTP ${res.status}`, status: res.status };
	if (res.status === 401 || res.status === 407) return { ...base, authRequired: res.status === 401 };
	if (base.existence !== "exists") return base;

	let final: URL | undefined;
	try {
		final = new URL(res.finalUrl);
	} catch {
		final = undefined;
	}
	if (final && isLoginRedirect(target, final)) {
		return { ...base, existence: "unknown", authRequired: true, detail: `login required (redirected to ${final.hostname}${final.pathname})` };
	}
	if (res.body === undefined) return base;

	const isHtml = /html|xml/i.test(res.contentType) || (res.contentType === "" && /<html\b/i.test(res.body.slice(0, 2000)));
	const page = isHtml ? htmlToText(res.body) : { title: "", text: res.body.trim() };
	if (isHtml && !res.cut && isSoft404(page.title, page.text)) {
		return { ...base, existence: "missing", detail: `HTTP ${res.status} but the page says "${page.title.slice(0, 80)}" (soft 404)` };
	}
	// Little text in a page that runs scripts: probably an application shell whose content is rendered
	// in the browser. What is there can contradict a statement, but cannot show that the page lacks it.
	const shell = isHtml && page.text.length < SHELL_MAX_CHARS && res.body.toLowerCase().includes("<script");
	return {
		...base,
		...(page.title ? { title: page.title } : {}),
		...(page.text ? { text: page.text.slice(0, MAX_TEXT_CHARS) } : {}),
		// Likewise a body that was cut off — and one cut off by a stalled connection must not be
		// remembered as the page.
		...(res.cut || shell || page.text.length > MAX_TEXT_CHARS ? { partial: true } : {}),
		...(res.cut === "error" ? { transient: true } : {}),
	};
}
