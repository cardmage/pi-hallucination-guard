/** Page text handling: HTML → readable text, and picking the passages that matter for a claim. */

const ENTITIES: Record<string, string> = {
	nbsp: " ",
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	copy: "©",
	reg: "®",
	trade: "™",
	laquo: "«",
	raquo: "»",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	middot: "·",
	times: "×",
};

export function decodeEntities(s: string): string {
	return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, body: string) => {
		if (body[0] === "#") {
			const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
			if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
			try {
				return String.fromCodePoint(code);
			} catch {
				return whole;
			}
		}
		return ENTITIES[body.toLowerCase()] ?? whole;
	});
}

export interface PageText {
	title: string;
	text: string;
}

/** Elements whose content is not page text. */
const DROP = new Set(["script", "style", "noscript", "svg", "template", "iframe", "nav", "footer", "select", "button", "form", "head"]);
/** Of those, the ones whose content is not markup: without an end tag, the rest of the document is theirs. */
const RAW = new Set(["script", "style"]);
const BLOCK = new Set(
	"p div section article main header aside h1 h2 h3 h4 h5 h6 li ul ol dl dt dd tr table thead tbody pre blockquote figure figcaption br hr".split(" "),
);
const TAG_NAME = /^<\/?([a-z][a-z0-9:-]*)/;

function asciiLower(s: string): string {
	// Unlike toLowerCase(), this never changes the length, so offsets stay valid in both strings.
	return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/**
 * Reduces an HTML document to its readable text: drops scripts, styles and page chrome,
 * keeps `<main>` / `<article>` when one holds most of the text, and keeps paragraph breaks.
 *
 * One forward pass with `indexOf`: pages come from arbitrary servers, and a tokenizer built from
 * regular expressions takes quadratic time on malformed markup (unclosed tags or comments).
 */
export function htmlToText(html: string): PageText {
	const lower = asciiLower(html);
	const n = html.length;
	const parts: string[] = [];
	let length = 0;
	const push = (s: string) => {
		if (!s) return;
		parts.push(s);
		length += s.length;
	};
	let title = "";
	/** Elements searched for an end tag that is not there: not searched again. */
	const unclosed = new Set<string>();
	/** Output range of the first `<main>` and `<article>`. */
	const regions: Record<string, { start: number; end: number }> = {};
	const endOfTag = (from: number): number => {
		const gt = html.indexOf(">", from);
		return gt === -1 ? n : gt + 1;
	};

	let i = 0;
	while (i < n) {
		const lt = html.indexOf("<", i);
		if (lt === -1) {
			push(html.slice(i));
			break;
		}
		push(html.slice(i, lt));
		if (lower.startsWith("<!--", lt)) {
			const end = html.indexOf("-->", lt + 4);
			if (end === -1) break;
			i = end + 3;
			continue;
		}
		const name = TAG_NAME.exec(lower.slice(lt, lt + 40))?.[1];
		if (!name && lower[lt + 1] !== "!" && lower[lt + 1] !== "?") {
			// A literal "<", as in "a < b".
			push("<");
			i = lt + 1;
			continue;
		}
		const gt = html.indexOf(">", lt + 1);
		if (gt === -1) break; // An unfinished tag at the end of a cut-off document.
		i = gt + 1;
		if (!name) continue; // <!doctype …>, <?xml …?>
		const closing = lower[lt + 1] === "/";

		if (!closing && (DROP.has(name) || name === "title") && !unclosed.has(name)) {
			const close = lower.indexOf(`</${name}`, gt + 1);
			if (close === -1) {
				if (RAW.has(name)) break;
				unclosed.add(name);
			} else {
				const inner = html.slice(gt + 1, close);
				if (!title && (name === "title" || name === "head")) title = name === "title" ? titleText(inner) : titleIn(inner);
				push("\n");
				i = endOfTag(close);
				continue;
			}
		}
		if (name === "main" || name === "article") {
			if (!closing && !regions[name]) regions[name] = { start: length, end: -1 };
			else if (closing && regions[name]) regions[name]!.end = length;
		}
		if (!closing && (name === "td" || name === "th")) push(" | ");
		else if (BLOCK.has(name)) push("\n");
	}

	const raw = parts.join("");
	const whole = toPlain(raw);
	// Prefer the main content element, unless it is a small part of the page (then it is probably not the content).
	for (const tag of ["main", "article"]) {
		const r = regions[tag];
		if (!r) continue;
		const plain = toPlain(raw.slice(r.start, r.end === -1 ? raw.length : r.end));
		if (plain.length >= 200 && plain.length >= whole.length * 0.3) return { title, text: plain };
	}
	return { title, text: whole };
}

/** Text of a `<title>` element's content. */
function titleText(inner: string): string {
	return collapse(decodeEntities(inner.length > 1000 ? inner.slice(0, 1000) : inner).replace(/<[^<>]*>/g, " "));
}

/** The title inside a `<head>`. */
function titleIn(head: string): string {
	const lower = asciiLower(head);
	const open = lower.indexOf("<title");
	if (open === -1) return "";
	const gt = head.indexOf(">", open);
	const close = gt === -1 ? -1 : lower.indexOf("</title", gt);
	return close === -1 ? "" : titleText(head.slice(gt + 1, close));
}

function toPlain(text: string): string {
	return decodeEntities(text)
		.split("\n")
		.map((line) => collapse(line))
		.filter((line) => line !== "" && line !== "|")
		.join("\n");
}

export function collapse(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

/** True when the text looks like HTML rather than plain text / markdown. */
export function looksLikeHtml(s: string): boolean {
	return /^\s*(?:<!doctype html|<html\b)/i.test(s) || /<\/(?:p|div|body|html)>/i.test(s.slice(0, 20000));
}

// ---------------------------------------------------------------------------
// Passage selection
// ---------------------------------------------------------------------------

const CJK = /[ᄀ-ᇿ぀-ヿ㄰-㆏一-鿿가-힯]/;
const STOPWORDS = new Set(
	"the a an and or of to in on for with by is are was were be been it its this that these those as at from not no can will has have had but if then than so such also may more most into over via per you your we our they their there here which what when where how why about use used using see".split(
		" ",
	),
);

/** Terms of a text: ASCII words / numbers / identifiers (lower-cased), and bigrams of CJK runs. */
export function terms(text: string): string[] {
	const out: string[] = [];
	const lower = text.toLowerCase();
	for (const m of lower.matchAll(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g)) {
		const w = m[0];
		if (w.length < 2 && !/\d/.test(w)) continue;
		if (STOPWORDS.has(w)) continue;
		out.push(w);
		// `max_tokens` / `v2.1` also count through their parts.
		if (/[._-]/.test(w)) for (const part of w.split(/[._-]/)) if (part.length > 1 && !STOPWORDS.has(part)) out.push(part);
	}
	for (const m of lower.matchAll(/[ᄀ-ᇿ぀-ヿ㄰-㆏一-鿿가-힯]+/g)) {
		const run = m[0];
		if (run.length === 1) continue;
		for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
	}
	return out;
}

/** Splits text into passages of roughly `size` characters at line / sentence boundaries. */
export function passages(text: string, size = 700): string[] {
	const out: string[] = [];
	let cur = "";
	const flush = () => {
		if (cur.trim()) out.push(cur.trim());
		cur = "";
	};
	for (const line of text.split("\n")) {
		let rest = line;
		while (rest.length > size * 1.5) {
			// A very long line: cut at a sentence end, else at a space.
			const window = rest.slice(0, size);
			let cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("。"), window.lastIndexOf("? "), window.lastIndexOf("! "));
			if (cut < size * 0.4) cut = window.lastIndexOf(" ");
			if (cut < size * 0.4) cut = size - 1;
			if (cur.length + cut > size) flush();
			cur += `${rest.slice(0, cut + 1)}\n`;
			flush();
			rest = rest.slice(cut + 1);
		}
		if (cur.length + rest.length > size && cur) flush();
		cur += `${rest}\n`;
	}
	flush();
	return out;
}

export interface Excerpt {
	text: string;
	/** False when the whole source fits. */
	partial: boolean;
}

/**
 * Returns at most `maxChars` of `source`, keeping the passages most relevant to `claim`
 * (in document order, gaps marked with `[…]`). The start of the page is always kept: it says
 * what the page is about. Short sources are returned whole.
 */
export function selectExcerpt(source: string, claim: string, maxChars: number): Excerpt {
	if (source.length <= maxChars) return { text: source, partial: false };

	const parts = passages(source);
	const claimTerms = new Set(terms(claim));
	// Document frequency → rare terms (numbers, identifiers, names) weigh more.
	const df = new Map<string, number>();
	const partTerms = parts.map((p) => {
		const set = new Set(terms(p));
		for (const t of set) if (claimTerms.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
		return set;
	});
	const weight = (t: string): number => {
		const idf = Math.log(1 + parts.length / (1 + (df.get(t) ?? 0)));
		const special = /\d/.test(t) || /[._-]/.test(t) || CJK.test(t) ? 1.5 : 1;
		return idf * special;
	};
	const scores = partTerms.map((set) => {
		let s = 0;
		for (const t of claimTerms) if (set.has(t)) s += weight(t);
		return s;
	});

	const headBudget = Math.min(1500, Math.floor(maxChars * 0.2));
	const chosen = new Set<number>();
	let used = 0;
	for (let i = 0; i < parts.length && used + parts[i]!.length <= headBudget; i++) {
		chosen.add(i);
		used += parts[i]!.length;
	}
	if (chosen.size === 0) {
		chosen.add(0);
		used = Math.min(parts[0]!.length, headBudget);
	}

	const order = scores
		.map((s, i) => ({ s, i }))
		.filter((x) => x.s > 0 && !chosen.has(x.i))
		.sort((a, b) => b.s - a.s || a.i - b.i);
	const take = (i: number): boolean => {
		if (i < 0 || i >= parts.length || chosen.has(i)) return true;
		if (used + parts[i]!.length > maxChars) return false;
		chosen.add(i);
		used += parts[i]!.length;
		return true;
	};
	for (const { i } of order) {
		if (!take(i)) continue;
		// The sentence that settles a claim is often next to the one that matches its keywords.
		take(i + 1);
		take(i - 1);
		if (used >= maxChars * 0.95) break;
	}
	// Nothing matched (for example a claim in another language): fill up from the top.
	for (let i = 0; i < parts.length && used < maxChars * 0.9; i++) take(i);

	const idx = [...chosen].sort((a, b) => a - b);
	let text = "";
	let prev = -1;
	for (const i of idx) {
		if (prev !== -1) text += i === prev + 1 ? "\n" : "\n[…]\n";
		const p = parts[i]!;
		text += i === 0 && p.length > headBudget && idx.length > 1 ? p.slice(0, headBudget) : p;
		prev = i;
	}
	if (prev < parts.length - 1) text += "\n[…]";
	return { text: text.slice(0, maxChars + 200), partial: true };
}
