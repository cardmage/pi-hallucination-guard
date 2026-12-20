import { describe, expect, it } from "vitest";
import { CITED } from "../src/claims.ts";
import { defaultConfig } from "../src/config.ts";
import { buildPrompt, Grounder, type GroundInput, itemNote, parseVerdict, quoteCheck, SYSTEM_PROMPT } from "../src/grounding.ts";
import { pickGroundingModel } from "../src/model.ts";
import type { GroundingConfig } from "../src/types.ts";
import { fakeModel, fakeRegistry } from "./helpers/fakes.ts";

const cfg = (over: Partial<GroundingConfig> = {}): GroundingConfig => ({ ...defaultConfig().grounding, ...over });
const input = (over: Partial<GroundInput> = {}): GroundInput => ({
	url: "https://a.com/doc",
	claim: { kind: "inline", passage: `The limit is 7 (${CITED}).`, plain: "The limit is 7 ()." },
	title: "Limits",
	source: "Limits\nThe limit is 7 attempts.",
	...over,
});
const signal = () => new AbortController().signal;
const verdict = (v: string, detail = "", quote = "") => JSON.stringify({ quote, verdict: v, detail });

describe("parseVerdict", () => {
	it("reads the JSON line", () => {
		expect(parseVerdict('{"quote":"The limit is 7 attempts.","compare":"Both say 7.","verdict":"SUPPORTED"}')).toEqual({ verdict: "SUPPORTED", detail: "Both say 7.", quote: "The limit is 7 attempts." });
		expect(parseVerdict('{"quote":"The limit is 7 attempts.","verdict":"SUPPORTED","detail":""}')).toEqual({ verdict: "SUPPORTED", detail: "", quote: "The limit is 7 attempts." });
		expect(parseVerdict('```json\n{"verdict":"contradicted","detail":"source says 7, not 9"}\n```')).toEqual({ verdict: "CONTRADICTED", detail: "source says 7, not 9" });
		expect(parseVerdict('Sure: {"verdict":"Not Found","detail":"x"} done')).toMatchObject({ verdict: "NOT_FOUND" });
	});

	it("accepts the names other prompts use", () => {
		expect(parseVerdict('{"verdict":"NOT_SUPPORTED","reason":"absent"}')).toEqual({ verdict: "NOT_FOUND", detail: "absent" });
		expect(parseVerdict('{"verdict":"refuted"}').verdict).toBe("CONTRADICTED");
	});

	it("recovers the verdict from broken or cut-off JSON", () => {
		expect(parseVerdict('{"quote":"he said "hi"","verdict":"SUPPORTED","detail":""}').verdict).toBe("SUPPORTED");
		expect(parseVerdict('{"quote":"x","verdict":"UNRELATED","detail":"the page is about shoes, n')).toMatchObject({ verdict: "UNRELATED", detail: "the page is about shoes, n" });
		expect(parseVerdict("I think this is NOT_FOUND.").verdict).toBe("NOT_FOUND");
		expect(parseVerdict("The claim is SUPPORTED").verdict).toBe("SUPPORTED");
	});

	it("gives up as UNKNOWN", () => {
		expect(parseVerdict("no idea")).toEqual({ verdict: "UNKNOWN", detail: "unparseable judge output" });
		expect(parseVerdict('{"verdict":"MAYBE"}').verdict).toBe("UNKNOWN");
	});
});

describe("quoteCheck", () => {
	const page = `Intro.\n${"Filler line about nothing.\n".repeat(2000)}The default terminationGracePeriodSeconds\n   setting is 30 seconds. It’s configurable.\n${"More filler.\n".repeat(2000)}`;

	it("finds quoted text word for word, across line breaks and quote styles, anywhere in a long page", () => {
		const passage = `The docs say: "The default terminationGracePeriodSeconds setting is 30 seconds." (${CITED})`;
		expect(quoteCheck(passage, page, true)).toContain('"The default terminationGracePeriodSeconds setting is 30 seconds." — occurs word for word in the page.');
		expect(quoteCheck(`As it says, “It's configurable.” (${CITED})`, page, true)).toBe("");
		expect(quoteCheck(`As the page puts it, “setting is 30 seconds. It's configurable” (${CITED})`, page, true)).toContain("occurs word for word");
	});

	it("reports a quotation that is not in the page, but only when the whole page was searched", () => {
		const passage = `The docs say: "Pods are immortal and are never rescheduled." (${CITED})`;
		expect(quoteCheck(passage, page, true)).toContain("does NOT occur word for word anywhere in the page");
		expect(quoteCheck(passage, page, false)).toBe("");
	});

	it("says nothing when the passage quotes nothing of substance", () => {
		expect(quoteCheck(`The limit is 7 (${CITED}) and the flag is "on".`, page, true)).toBe("");
	});

	it("is passed to the judge on both passes", async () => {
		const model = fakeModel("anthropic", "claude-haiku-5-5");
		const registry = fakeRegistry({ models: [model], reply: '{"quote":"","compare":"x","verdict":"NOT_FOUND"}' });
		const g = new Grounder({ model, registry, config: cfg() });
		await g.judge(input({ claim: { kind: "inline", passage: `The docs say: "The default terminationGracePeriodSeconds setting is 30 seconds." (${CITED})`, plain: "x" }, source: page }), signal());
		expect(registry.calls).toHaveLength(2);
		for (const call of registry.calls) expect(call.prompt).toContain("occurs word for word in the page");
	});
});

describe("itemNote", () => {
	const model = fakeModel("anthropic", "claude-haiku-5-5");

	it("tells the judge that a linked issue may only be announced as filed, on both passes", async () => {
		const registry = fakeRegistry({ models: [model], reply: '{"quote":"State: open","compare":"x","verdict":"CONTRADICTED"}' });
		const g = new Grounder({ model, registry, config: cfg() });
		await g.judge(input({ claim: { kind: "inline", passage: `이슈 등록했습니다: ${CITED}`, plain: "이슈 등록했습니다:" }, sourceKind: "issue" }), signal());
		expect(registry.calls).toHaveLength(2);
		for (const call of registry.calls) expect(call.prompt).toContain("SOURCE is an issue. If the cited statement only announces that it was filed");
		expect(itemNote("pull request")).toContain("SOURCE is a pull request.");
	});

	it("leaves the prompt for every other page as it was", async () => {
		const registry = fakeRegistry({ models: [model], reply: verdict("SUPPORTED") });
		await new Grounder({ model, registry, config: cfg() }).judge(input(), signal());
		expect(registry.calls[0]!.prompt).toBe(buildPrompt(input(), input().source, false));
		expect(itemNote(undefined)).toBe("");
	});
});

describe("buildPrompt", () => {
	it("shows the passage, the source and whether it is complete", () => {
		const p = buildPrompt(input(), "The limit is 7 attempts.", false);
		expect(p).toContain("URL: https://a.com/doc");
		expect(p).toContain(`The limit is 7 (${CITED}).`);
		expect(p).toContain("SOURCE (COMPLETE) — page title: Limits:");
		expect(buildPrompt(input(), "x", true)).toContain("SOURCE (PARTIAL)");
		expect(SYSTEM_PROMPT).toContain(CITED);
	});
});

describe("Grounder", () => {
	const model = fakeModel("anthropic", "claude-haiku-5-5", { reasoning: true });

	it("asks the model once, without thinking and without retries", async () => {
		const registry = fakeRegistry({ models: [model], reply: verdict("SUPPORTED", "", "The limit is 7 attempts.") });
		const g = new Grounder({ model, registry, config: cfg() });
		const r = await g.judge(input(), signal());
		expect(r).toMatchObject({ verdict: "SUPPORTED", quote: "The limit is 7 attempts.", model: "anthropic/claude-haiku-5-5", passes: 1 });
		expect(registry.calls).toHaveLength(1);
		const call = registry.calls[0]!;
		expect(call.context.systemPrompt).toBe(SYSTEM_PROMPT);
		expect(call.options).toMatchObject({ maxRetries: 0, maxTokens: 512 });
		expect(call.options).not.toHaveProperty("reasoning");
		expect(call.prompt).toContain("SOURCE (COMPLETE)");
	});

	it("passes the thinking level on only when it is configured and supported", async () => {
		const registry = fakeRegistry({ models: [model], reply: verdict("SUPPORTED") });
		await new Grounder({ model, registry, config: cfg({ thinking: "low" }) }).judge(input(), signal());
		expect(registry.calls[0]!.options).toMatchObject({ reasoning: "low", maxTokens: 2048 });
		const plain = fakeModel("x", "small-mini");
		const registry2 = fakeRegistry({ models: [plain], reply: verdict("SUPPORTED") });
		await new Grounder({ model: plain, registry: registry2, config: cfg({ thinking: "low" }) }).judge(input(), signal());
		expect(registry2.calls[0]!.options).not.toHaveProperty("reasoning");
	});

	it("looks at more of a long page before concluding that something is not there", async () => {
		const long = `Limits\n${"Filler paragraph about nothing in particular.\n".repeat(400)}The limit is 7 attempts.\n${"More filler text here.\n".repeat(400)}`;
		let n = 0;
		const registry = fakeRegistry({ models: [model], reply: () => (++n === 1 ? verdict("NOT_FOUND", "not visible") : verdict("SUPPORTED")) });
		const g = new Grounder({ model, registry, config: cfg({ maxChars: 2000, retryMaxChars: 100000 }) });
		const r = await g.judge(input({ source: long }), signal());
		expect(r).toMatchObject({ verdict: "SUPPORTED", passes: 2 });
		expect(registry.calls[0]!.prompt).toContain("SOURCE (PARTIAL)");
		expect(registry.calls[1]!.prompt).toContain("SOURCE (COMPLETE)");
		expect(registry.calls[1]!.prompt.length).toBeGreaterThan(registry.calls[0]!.prompt.length * 3);
	});

	it("asks for a second opinion before a negative verdict stands", async () => {
		for (const first of ["CONTRADICTED", "NOT_FOUND", "UNRELATED"]) {
			// Confirmed: the second reviewer agrees.
			const agree = fakeRegistry({ models: [model], reply: verdict(first, "says 9, not 7") });
			const stands = await new Grounder({ model, registry: agree, config: cfg() }).judge(input(), signal());
			expect(stands).toMatchObject({ verdict: first, passes: 2 });
			expect(agree.calls).toHaveLength(2);
			expect(agree.calls[0]!.prompt).not.toContain("A first reviewer");
			expect(agree.calls[1]!.prompt).toContain(`A first reviewer answered ${first}: says 9, not 7`);

			// Overturned: the first reviewer slipped.
			let n = 0;
			const overturn = fakeRegistry({ models: [model], reply: () => (++n === 1 ? verdict(first, "slip") : verdict("SUPPORTED")) });
			expect(await new Grounder({ model, registry: overturn, config: cfg() }).judge(input(), signal())).toMatchObject({ verdict: "SUPPORTED", passes: 2 });
		}
	});

	it("drops a negative verdict that could not be confirmed", async () => {
		let n = 0;
		const registry = {
			streamSimple: () => {
				if (++n > 1) throw new Error("rate limited");
				return { result: async () => ({ role: "assistant", content: [{ type: "text", text: verdict("CONTRADICTED", "says 9") }], stopReason: "stop" }) } as never;
			},
		};
		const r = await new Grounder({ model, registry, config: cfg() }).judge(input(), signal());
		expect(r).toMatchObject({ verdict: "UNKNOWN", detail: "could not be confirmed", passes: 2 });
	});

	it("asks once when the verdict is positive or the second pass is off", async () => {
		for (const [reply, retry] of [
			[verdict("SUPPORTED"), 60000],
			[verdict("UNKNOWN"), 60000],
			[verdict("CONTRADICTED", "says 9"), 0],
		] as const) {
			const registry = fakeRegistry({ models: [model], reply });
			const r = await new Grounder({ model, registry, config: cfg({ retryMaxChars: retry }) }).judge(input(), signal());
			expect(registry.calls).toHaveLength(1);
			expect(r.passes).toBe(1);
		}
	});

	it("never calls a fragment of a page 'not found'", async () => {
		const registry = fakeRegistry({ models: [model], reply: verdict("NOT_FOUND", "not in the snippet") });
		const r = await new Grounder({ model, registry, config: cfg() }).judge(input({ sourcePartial: true }), signal());
		expect(r.verdict).toBe("UNKNOWN");
		expect(registry.calls[0]!.prompt).toContain("SOURCE (PARTIAL)");
		// A contradiction in the snippet still counts.
		const registry2 = fakeRegistry({ models: [model], reply: verdict("CONTRADICTED", "says 9") });
		expect((await new Grounder({ model, registry: registry2, config: cfg() }).judge(input({ sourcePartial: true }), signal())).verdict).toBe("CONTRADICTED");
	});

	it("judges an identical citation only once", async () => {
		const registry = fakeRegistry({ models: [model], reply: verdict("SUPPORTED") });
		const g = new Grounder({ model, registry, config: cfg() });
		const [a, b] = await Promise.all([g.judge(input(), signal()), g.judge(input(), signal())]);
		const c = await g.judge(input(), signal());
		expect(registry.calls).toHaveLength(1);
		expect([a.verdict, b.verdict, c.verdict]).toEqual(["SUPPORTED", "SUPPORTED", "SUPPORTED"]);
		expect(c.passes).toBe(0);
		await g.judge(input({ claim: { kind: "inline", passage: `Other (${CITED}).`, plain: "Other" } }), signal());
		expect(registry.calls).toHaveLength(2);
	});

	it("fails open, reports the first error, and leaves a failing provider alone for a while", async () => {
		for (const opts of [{ throws: true }, { stopReason: "error" as const }]) {
			const registry = fakeRegistry({ models: [model], ...opts });
			const g = new Grounder({ model, registry, config: cfg() });
			expect(await g.judge(input(), signal())).toMatchObject({ verdict: "UNKNOWN", detail: "judge failed" });
			expect(g.lastError).toContain("anthropic/claude-haiku-5-5");
			// The next citation is not sent at all, and is not remembered as judged.
			expect((await g.judge(input({ url: "https://a.com/other" }), signal())).verdict).toBe("UNKNOWN");
			expect(registry.calls).toHaveLength(1);
		}
	});

	it("times out and aborts", async () => {
		const registry = fakeRegistry({ models: [model], hang: true });
		const slow = new Grounder({ model, registry, config: cfg({ timeoutMs: 1000 }) });
		const started = Date.now();
		expect((await slow.judge(input(), signal())).verdict).toBe("UNKNOWN");
		expect(Date.now() - started).toBeLessThan(3000);
		expect(slow.lastError).toContain("timeout");

		const g = new Grounder({ model, registry: fakeRegistry({ models: [model], hang: true }), config: cfg() });
		const controller = new AbortController();
		const pending = g.judge(input(), controller.signal);
		controller.abort();
		expect((await pending).verdict).toBe("UNKNOWN");
		expect(g.lastError).toBeUndefined();
	});

	it("limits concurrent calls", async () => {
		let active = 0;
		let peak = 0;
		const registry = {
			streamSimple: () =>
				({
					result: async () => {
						active++;
						peak = Math.max(peak, active);
						await new Promise((r) => setTimeout(r, 20));
						active--;
						return { role: "assistant", content: [{ type: "text", text: verdict("SUPPORTED") }], stopReason: "stop" };
					},
				}) as never,
		};
		const g = new Grounder({ model, registry, config: cfg({ concurrency: 2 }) });
		await Promise.all(Array.from({ length: 6 }, (_, i) => g.judge(input({ url: `https://a.com/${i}` }), signal())));
		expect(peak).toBe(2);
	});

	it("passes without a model", async () => {
		const g = new Grounder({ model: undefined, registry: fakeRegistry({ models: [] }), config: cfg() });
		expect(await g.judge(input(), signal())).toMatchObject({ verdict: "UNKNOWN" });
		expect(g.modelLabel).toBe("none");
	});
});

describe("pickGroundingModel", () => {
	const sonnet = fakeModel("anthropic", "claude-sonnet-5-5", { cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } });
	const haiku45 = fakeModel("anthropic", "claude-haiku-4-5", { cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 } });
	const haiku55 = fakeModel("anthropic", "claude-haiku-5-5", { cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 } });
	const flash = fakeModel("google", "gemini-3.8-flash", { cost: { input: 0.3, output: 2.5, cacheRead: 0, cacheWrite: 0 } });
	const embed = fakeModel("openai", "text-embedding-3-small");
	const none = { provider: null, model: null };

	it("uses the configured model when it exists and is logged in", () => {
		const registry = fakeRegistry({ models: [sonnet, haiku55, flash] });
		expect(pickGroundingModel({ provider: "google", model: "gemini-3.8-flash" }, registry, sonnet)).toEqual({ model: flash, how: "configured" });
		expect(pickGroundingModel({ provider: null, model: "claude-haiku-5-5" }, registry, sonnet).model).toBe(haiku55);
	});

	it("warns and chooses automatically when the configured model cannot be used", () => {
		const registry = fakeRegistry({ models: [sonnet, haiku55, flash], noAuth: ["google"] });
		const noAuth = pickGroundingModel({ provider: "google", model: "gemini-3.8-flash" }, registry, sonnet);
		expect(noAuth).toMatchObject({ model: haiku55, how: "auto" });
		expect(noAuth.warning).toContain("no configured auth");
		expect(pickGroundingModel({ provider: "x", model: "y" }, registry, sonnet).warning).toContain("not found");
		expect(pickGroundingModel({ provider: "x", model: null }, registry, sonnet).warning).toContain("grounding.model is required");
	});

	it("prefers a fast model of the session's provider, the newest at equal price", () => {
		const registry = fakeRegistry({ models: [sonnet, haiku45, haiku55, flash, embed] });
		expect(pickGroundingModel(none, registry, sonnet)).toEqual({ model: haiku55, how: "auto" });
		// No fast model at the session's provider: the cheapest fast model elsewhere.
		const other = fakeRegistry({ models: [sonnet, flash, embed] });
		expect(pickGroundingModel(none, other, sonnet).model).toBe(flash);
	});

	it("stays inside the user's enabled models when one of them is fast", () => {
		const registry = fakeRegistry({ models: [sonnet, haiku45, haiku55, flash] });
		expect(pickGroundingModel(none, registry, sonnet, [sonnet, haiku45]).model).toBe(haiku45);
		expect(pickGroundingModel(none, registry, sonnet, [sonnet]).model).toBe(haiku55);
	});

	it("falls back to the session model", () => {
		const registry = fakeRegistry({ models: [sonnet, embed] });
		expect(pickGroundingModel(none, registry, sonnet)).toEqual({ model: sonnet, how: "session" });
		expect(pickGroundingModel(none, fakeRegistry({ models: [haiku55], noAuth: ["anthropic"] }), undefined).model).toBeUndefined();
	});
});
