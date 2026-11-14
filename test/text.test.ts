import { describe, expect, it } from "vitest";
import { decodeEntities, htmlToText, looksLikeHtml, passages, selectExcerpt, terms } from "../src/text.ts";

describe("htmlToText", () => {
	it("drops scripts, styles and page chrome, and keeps the title and paragraph breaks", () => {
		const html = `<!doctype html><html><head><title>Widget &amp; Gadget Guide</title><style>p{color:red}</style></head>
			<body><nav><a href="/">Home</a><a href="/docs">Docs</a></nav>
			<script>alert("x")</script>
			<h1>Overview</h1><p>Widgets support <b>only</b> JSON&nbsp;in v2.</p><p>Second&#39;s paragraph &#x2014; done.</p>
			<footer>© Example</footer></body></html>`;
		const page = htmlToText(html);
		expect(page.title).toBe("Widget & Gadget Guide");
		expect(page.text).toBe("Overview\nWidgets support only JSON in v2.\nSecond's paragraph — done.");
	});

	it("prefers <main> / <article> when it holds a real share of the page", () => {
		const body = "The quick brown fox explains the retry policy in detail. ".repeat(8);
		const html = `<html><body><div class="sidebar">${"Menu item. ".repeat(10)}</div><main><p>${body}</p></main></body></html>`;
		expect(htmlToText(html).text).toBe(body.trim());
		// A tiny <main> next to a lot of text is not the content.
		const odd = `<html><body><main><p>Hi</p></main><div>${body.repeat(3)}</div></body></html>`;
		expect(htmlToText(odd).text).toContain("retry policy");
	});

	it("separates table cells and list items", () => {
		const page = htmlToText("<table><tr><th>Option</th><th>Default</th></tr><tr><td>timeout</td><td>30</td></tr></table><ul><li>one</li><li>two</li></ul>");
		expect(page.text).toBe("| Option | Default\n| timeout | 30\none\ntwo");
	});

	it("decodes entities", () => {
		expect(decodeEntities("a &lt; b &amp;&amp; c &gt; d &quot;q&quot; &#65;&#x42; &unknown;")).toBe('a < b && c > d "q" AB &unknown;');
	});

	it("tells HTML from plain text", () => {
		expect(looksLikeHtml("<!DOCTYPE html><html>…")).toBe(true);
		expect(looksLikeHtml("# Title\n\nSome <b>markdown</b> text")).toBe(false);
		expect(looksLikeHtml("<div><p>fragment</p></div>")).toBe(true);
	});
});

describe("terms", () => {
	it("keeps numbers, identifiers and their parts, and drops stop words", () => {
		expect(terms("The max_tokens default is 4096 in v2.1")).toEqual(["max_tokens", "max", "tokens", "default", "4096", "v2.1", "v2"]);
	});

	it("turns CJK runs into bigrams", () => {
		expect(terms("기본값은 30초")).toEqual(["30", "기본", "본값", "값은"]);
	});
});

describe("passages", () => {
	it("splits at line boundaries and cuts over-long lines at sentence ends", () => {
		const text = `${"Short line.\n".repeat(5)}${"A long sentence that goes on. ".repeat(80)}`;
		const parts = passages(text, 300);
		expect(parts.length).toBeGreaterThan(5);
		expect(parts.every((p) => p.length <= 460)).toBe(true);
		expect(parts.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " ").trim());
	});
});

describe("selectExcerpt", () => {
	const filler = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `Paragraph ${tag}${i} talks about unrelated housekeeping matters of the project.`).join("\n");
	const source = `Retry guide\nThis page describes the client.\n${filler(200, "a")}\nThe default retry limit is 7 attempts and the backoff starts at 250 ms.\n${filler(200, "b")}`;

	it("returns short sources whole", () => {
		expect(selectExcerpt("tiny page", "anything", 1000)).toEqual({ text: "tiny page", partial: false });
	});

	it("keeps the start of the page and the passage that matches the claim", () => {
		const ex = selectExcerpt(source, "The default retry limit is 7 attempts", 3000);
		expect(ex.partial).toBe(true);
		expect(ex.text.length).toBeLessThanOrEqual(3200);
		expect(ex.text.startsWith("Retry guide")).toBe(true);
		expect(ex.text).toContain("default retry limit is 7 attempts");
		expect(ex.text).toContain("[…]");
	});

	it("finds a passage through shared numbers and identifiers when the claim is in another language", () => {
		const ex = selectExcerpt(source, "기본 재시도 횟수는 7회이고 backoff 는 250 ms 부터 시작합니다", 3000);
		expect(ex.text).toContain("backoff starts at 250 ms");
	});

	it("falls back to the top of the page when nothing matches", () => {
		const ex = selectExcerpt(source, "zzz qqq", 2000);
		expect(ex.partial).toBe(true);
		expect(ex.text.startsWith("Retry guide")).toBe(true);
		expect(ex.text.length).toBeGreaterThan(1500);
	});
});
