/**
 * Finds what an answer says on the strength of a cited URL: the passage the model must check
 * against the page. The target citation is replaced by ⟦CITED⟧ and every other URL by ⟦other⟧,
 * so the judge knows which statements belong to this source.
 */

import type { ExtractedUrl } from "./extractor.ts";

export const CITED = "⟦CITED⟧";
export const OTHER = "⟦other⟧";

export type ClaimKind =
	/** The URL sits in the sentence / list item it supports. */
	| "inline"
	/** The URL is in a numbered reference list; the passage holds the sentences carrying that number. */
	| "footnote"
	/** The URL is listed as a source without a statement of its own. */
	| "reference";

export interface Claim {
	kind: ClaimKind;
	/** Passage with the citation markers. */
	passage: string;
	/** The same passage without markers and link syntax, for keyword matching. */
	plain: string;
}

const MAX_PASSAGE = 1200;
const SOURCES_HEADING = /^\s*(?:#{1,6}\s*|\*\*|__)?\s*(?:sources?|references?|citations?|links?|further reading|see also|출처|참고\s*(?:자료|문헌|링크)?|참조|레퍼런스|관련\s*링크|링크)\s*(?:\*\*|__)?\s*:?\s*$/i;
/** A list item or table row. */
const ITEM = /^\s*(?:[-*+]|\d{1,3}[.)])\s+|^\s*\|/;
/** Fewer letters and digits than this (besides the link) is a label, not a statement. */
const BARE = 20;
const REF_ENTRY = /^\s*(?:[-*+]\s*)?(?:\[\^?(\d{1,3})\]:?|(\d{1,3})[.)])\s+/;

interface Line {
	text: string;
	start: number;
	end: number;
}

function splitLines(text: string): Line[] {
	const out: Line[] = [];
	let pos = 0;
	for (const raw of text.split("\n")) {
		out.push({ text: raw, start: pos, end: pos + raw.length });
		pos += raw.length + 1;
	}
	return out;
}

/** Replaces URLs (and the markdown link syntax around them) with markers. Link labels are kept. */
function mark(text: string, offset: number, target: ExtractedUrl, all: readonly ExtractedUrl[]): string {
	const inside = all
		.filter((u) => u.index >= offset && u.index + u.length <= offset + text.length)
		.sort((a, b) => b.index - a.index);
	let out = text;
	for (const u of inside) {
		const marker = u.index === target.index ? CITED : OTHER;
		let s = u.index - offset;
		let e = s + u.length;
		// `[label](url)` → `label ⟦CITED⟧`; `<url>` → marker.
		if (out[s - 1] === "(" && out[s - 2] === "]") {
			const close = out.indexOf(")", e);
			const open = out.lastIndexOf("[", s - 2);
			if (close !== -1 && open !== -1 && !out.slice(open, s - 2).includes("\n")) {
				const label = out.slice(open + 1, s - 2);
				const keep = /^\s*(?:\[?\^?\d{1,3}\]?|source|link|here|출처|링크)\s*$/i.test(label) ? "" : `${label} `;
				out = `${out.slice(0, open)}${keep}${marker}${out.slice(close + 1)}`;
				continue;
			}
		}
		if (out[s - 1] === "<" && out[e] === ">") {
			s--;
			e++;
		}
		out = `${out.slice(0, s)}${marker}${out.slice(e)}`;
	}
	return out;
}

export function stripMarkers(passage: string): string {
	return passage
		.replaceAll(CITED, " ")
		.replaceAll(OTHER, " ")
		.replace(/[*_`#>|]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Letters and digits outside of markers: how much the passage actually says. */
function substance(passage: string): number {
	return stripMarkers(passage).replace(/[^\p{L}\p{N}]/gu, "").length;
}

function clip(text: string, around: number): string {
	if (text.length <= MAX_PASSAGE) return text;
	const start = Math.max(0, Math.min(around - MAX_PASSAGE / 2, text.length - MAX_PASSAGE));
	return `${start > 0 ? "…" : ""}${text.slice(start, start + MAX_PASSAGE)}${start + MAX_PASSAGE < text.length ? "…" : ""}`;
}

/** Sentences of `text` that contain `needle`. */
function sentencesWith(text: string, needle: RegExp): string[] {
	const out: string[] = [];
	for (const line of text.split("\n")) {
		if (!needle.test(line)) continue;
		const parts = line.split(/(?<=[.!?。])\s+(?=\S)/);
		for (let i = 0; i < parts.length; i++) {
			const p = parts[i]!;
			if (!needle.test(p)) continue;
			// A marker at the very start of a sentence belongs to the one before it.
			const lead = /^\s*(?:\[\^?\d{1,3}\]|【\d{1,3}】)/.test(p) && i > 0 ? `${parts[i - 1]} ` : "";
			out.push((lead + p).trim());
		}
	}
	return out;
}

/**
 * Builds the claim for one URL of the answer. `all` are all URLs extracted from the same text
 * (code blocks included or not — only their offsets matter).
 */
export function claimFor(answer: string, target: ExtractedUrl, all: readonly ExtractedUrl[]): Claim {
	const lines = splitLines(answer);
	const li = Math.max(0, lines.findIndex((l) => target.index >= l.start && target.index <= l.end));
	const line = lines[li]!;

	// Is this line inside a "Sources:" block? Walk up over non-blank lines to a heading.
	let inSources = false;
	let sourcesStart = -1;
	for (let i = li; i >= 0 && li - i < 40; i--) {
		const t = lines[i]!.text;
		if (SOURCES_HEADING.test(t)) {
			inSources = true;
			sourcesStart = i;
			break;
		}
		if (i < li && t.trim() === "" && lines[i - 1] && lines[i - 1]!.text.trim() !== "" && !SOURCES_HEADING.test(lines[i - 1]!.text)) {
			// A blank line followed (upwards) by ordinary text: the block ended without a heading.
			if (!REF_ENTRY.test(lines[i + 1]?.text ?? "")) break;
		}
	}

	const markedLine = mark(line.text, line.start, target, all);
	const ref = REF_ENTRY.exec(line.text);
	const refNo = ref ? (ref[1] ?? ref[2]) : undefined;
	const lineIsBare = substance(markedLine.replace(REF_ENTRY, "")) < BARE;

	// --- Footnote: "[3] https://…" with "[3]" used in the body. -----------------
	if (refNo && (inSources || lineIsBare)) {
		const bodyEnd = sourcesStart >= 0 ? lines[sourcesStart]!.start : line.start;
		const body = answer.slice(0, bodyEnd);
		const needle = new RegExp(`\\[\\^?${refNo}\\]|【${refNo}】|\\[${refNo}[,\\]]|[,\\[]\\s*${refNo}\\]`);
		const found = sentencesWith(body, needle).filter((s) => !REF_ENTRY.test(s) || substance(s) > 60);
		if (found.length > 0) {
			const marker = new RegExp(`\\[\\^?${refNo}\\]|【${refNo}】`, "g");
			const text = found.slice(0, 4).join("\n").replace(marker, CITED);
			const passage = clip(text.includes(CITED) ? text : `${text} ${CITED}`, text.indexOf(CITED));
			const label = stripMarkers(markedLine.replace(REF_ENTRY, ""));
			return { kind: "footnote", passage: label ? `${passage}\n(reference entry: ${label})` : passage, plain: stripMarkers(passage) };
		}
	}

	// --- Reference: a source list entry without a statement. --------------------
	if (inSources || (lineIsBare && inLinkDump(lines, li))) {
		const label = stripMarkers(markedLine.replace(REF_ENTRY, "").replace(/^\s*[-*+]\s*/, ""));
		const bodyEnd = sourcesStart >= 0 ? lines[sourcesStart]!.start : line.start;
		const overview = answer.slice(0, bodyEnd).trim().slice(0, 500);
		const head = `Listed as a source${label ? `: "${label}"` : ""} ${CITED}`;
		const passage = overview ? `${head}\n\nThe answer it is listed under begins:\n${overview}${overview.length >= 500 ? "…" : ""}` : head;
		return { kind: "reference", passage, plain: `${label} ${stripMarkers(overview)}`.trim() };
	}

	// --- Inline: the paragraph (or list item) holding the URL. ------------------
	const isItem = ITEM.test(line.text);
	let from = li;
	let to = li;
	if (!isItem) {
		while (from > 0 && lines[from - 1]!.text.trim() !== "" && !/^\s*(?:[-*+]|\d{1,3}[.)]|#{1,6})\s+/.test(lines[from - 1]!.text)) from--;
		while (to < lines.length - 1 && lines[to + 1]!.text.trim() !== "" && !/^\s*(?:[-*+]|\d{1,3}[.)]|#{1,6})\s+/.test(lines[to + 1]!.text)) to++;
	} else {
		// Continuation lines of the item (indented, not a new item).
		while (to < lines.length - 1 && /^\s{2,}\S/.test(lines[to + 1]!.text) && !/^\s*(?:[-*+]|\d{1,3}[.)])\s+/.test(lines[to + 1]!.text)) to++;
	}
	const start = lines[from]!.start;
	const end = lines[to]!.end;
	let passage = mark(answer.slice(start, end), start, target, all);

	if (isItem) {
		// The line that introduces the list ("Changes in v7:") says what the items are about.
		let up = li - 1;
		while (up >= 0 && li - up < 40 && (lines[up]!.text.trim() === "" || ITEM.test(lines[up]!.text) || /^\s{2,}\S/.test(lines[up]!.text))) up--;
		const lead = up >= 0 && li - up < 40 ? lines[up]!.text.trim() : "";
		if (lead && lead.length <= 300) passage = `${mark(lines[up]!.text, lines[up]!.start, target, all).trim()}\n${passage}`;
	} else if (substance(passage) < BARE) {
		// A URL alone on its line, under the statement it supports: the statement is the text right above.
		let up = from - 1;
		while (up >= 0 && lines[up]!.text.trim() === "") up--;
		if (up >= 0) {
			let upFrom = up;
			while (upFrom > 0 && lines[upFrom - 1]!.text.trim() !== "" && up - upFrom < 6) upFrom--;
			const before = mark(answer.slice(lines[upFrom]!.start, lines[up]!.end), lines[upFrom]!.start, target, all);
			passage = `${before.length > 600 ? `…${before.slice(-600)}` : before}\n${passage}`;
		}
	}
	passage = clip(passage, passage.indexOf(CITED));
	return { kind: "inline", passage, plain: stripMarkers(passage) };
}

const BARE_LINK_LINE = /^\s*(?:[-*+]\s*|\d{1,3}[.)]\s*)?(?:<?https?:\/\/\S+>?|\[[^\]]*\]\([^)]*\))\s*$/;

/** True when the nearest non-blank neighbour is also a bare link line: a list of links, not a cited statement. */
function inLinkDump(lines: readonly Line[], li: number): boolean {
	for (const step of [-1, 1]) {
		let i = li + step;
		while (i >= 0 && i < lines.length && lines[i]!.text.trim() === "") i += step;
		if (i >= 0 && i < lines.length && BARE_LINK_LINE.test(lines[i]!.text)) return true;
	}
	return false;
}
