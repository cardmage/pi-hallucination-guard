import { describe, expect, it } from "vitest";
import { CITED, claimFor, OTHER } from "../src/claims.ts";
import { extractUrls } from "../src/extractor.ts";

function claim(answer: string, url: string) {
	const all = extractUrls(answer);
	const target = all.find((u) => u.url === url || u.url.startsWith(url));
	if (!target) throw new Error(`URL not found in answer: ${url}`);
	return claimFor(answer, target, all);
}

describe("claimFor", () => {
	it("uses the paragraph around an inline link and marks the citation", () => {
		const answer = "Intro paragraph.\n\nThe default timeout is 30 seconds ([docs](https://a.com/timeout)). It can be changed.\n\nOutro.";
		const c = claim(answer, "https://a.com/timeout");
		expect(c.kind).toBe("inline");
		expect(c.passage).toBe(`The default timeout is 30 seconds (docs ${CITED}). It can be changed.`);
		expect(c.plain).toBe("The default timeout is 30 seconds (docs ). It can be changed.");
	});

	it("marks the other citations of the same paragraph as other", () => {
		const answer = "X is 5 ([a](https://a.com/x)). Y is 7 ([b](https://b.com/y)).";
		expect(claim(answer, "https://a.com/x").passage).toBe(`X is 5 (a ${CITED}). Y is 7 (b ${OTHER}).`);
		expect(claim(answer, "https://b.com/y").passage).toBe(`X is 5 (a ${OTHER}). Y is 7 (b ${CITED}).`);
	});

	it("treats a list item as its own statement, introduced by the line above the list", () => {
		const answer = "Intro.\n\nRelease dates:\n- Alpha was released in 2019 (https://a.com/alpha).\n- Beta was released in 2021 (https://b.com/beta).\n  It replaced Alpha.\n- Gamma is planned.\n";
		const c = claim(answer, "https://b.com/beta");
		expect(c.kind).toBe("inline");
		expect(c.passage).toBe(`Release dates:\n- Beta was released in 2021 (${CITED}).\n  It replaced Alpha.`);
	});

	it("takes the text above when the URL stands alone under a statement", () => {
		const answer = "The service keeps logs for 90 days by default.\n\nhttps://a.com/retention\n";
		const c = claim(answer, "https://a.com/retention");
		expect(c.kind).toBe("inline");
		expect(c.passage).toBe(`The service keeps logs for 90 days by default.\n${CITED}`);
	});

	it("drops link labels that say nothing", () => {
		const answer = "Pods share storage ([source](https://k8s.io/pods)) and network ([1](https://k8s.io/net)).";
		expect(claim(answer, "https://k8s.io/pods").passage).toBe(`Pods share storage (${CITED}) and network (${OTHER}).`);
	});

	it("follows a numbered reference back to the sentences that carry its number", () => {
		const answer = [
			"The model reached 28.4 BLEU on English-to-German [1]. Training took 3.5 days [1][2].",
			"Pods are the smallest deployable unit [2].",
			"",
			"References:",
			"[1] https://arxiv.org/abs/1706.03762",
			"[2] https://kubernetes.io/docs/concepts/workloads/pods/",
		].join("\n");
		const one = claim(answer, "https://arxiv.org/abs/1706.03762");
		expect(one.kind).toBe("footnote");
		expect(one.passage).toContain(`28.4 BLEU on English-to-German ${CITED}`);
		expect(one.passage).toContain("Training took 3.5 days");
		expect(one.passage).not.toContain("smallest deployable");
		const two = claim(answer, "https://kubernetes.io/docs/concepts/workloads/pods/");
		expect(two.kind).toBe("footnote");
		expect(two.passage).toContain(`Pods are the smallest deployable unit ${CITED}`);
		expect(two.passage).not.toContain("28.4 BLEU");
	});

	it("handles markdown footnotes ([^1])", () => {
		const answer = "파드는 가장 작은 배포 단위입니다[^1].\n\n[^1]: https://kubernetes.io/docs/concepts/workloads/pods/";
		const c = claim(answer, "https://kubernetes.io/docs/concepts/workloads/pods/");
		expect(c.kind).toBe("footnote");
		expect(c.passage).toBe(`파드는 가장 작은 배포 단위입니다${CITED}.`);
	});

	it("treats an entry of a sources list as a reference and gives the answer as context", () => {
		const answer = "Transformers rely on attention instead of recurrence.\n\nSources:\n- https://arxiv.org/abs/1706.03762\n- [Wikipedia](https://en.wikipedia.org/wiki/Transformer)";
		const c = claim(answer, "https://en.wikipedia.org/wiki/Transformer");
		expect(c.kind).toBe("reference");
		expect(c.passage).toContain(`Listed as a source: "Wikipedia" ${CITED}`);
		expect(c.passage).toContain("Transformers rely on attention");
		expect(claim(answer, "https://arxiv.org/abs/1706.03762").kind).toBe("reference");
	});

	it("recognises Korean source headings", () => {
		const answer = "기본 타임아웃은 30초입니다.\n\n**출처**\n- https://a.com/timeout";
		expect(claim(answer, "https://a.com/timeout").kind).toBe("reference");
	});

	it("treats a run of bare links without a heading as references", () => {
		const answer = "Some explanation of the topic.\n\nhttps://a.com/one\nhttps://b.com/two\n";
		expect(claim(answer, "https://a.com/one").kind).toBe("reference");
		expect(claim(answer, "https://b.com/two").kind).toBe("reference");
	});

	it("clips very long paragraphs around the citation", () => {
		const answer = `${"Filler sentence number one. ".repeat(80)}The limit is 42 (https://a.com/limit). ${"More filler here. ".repeat(80)}`;
		const c = claim(answer, "https://a.com/limit");
		expect(c.passage.length).toBeLessThanOrEqual(1210);
		expect(c.passage).toContain(`The limit is 42 (${CITED})`);
	});
});
