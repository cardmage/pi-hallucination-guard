/** Picks the model for stage 2: the configured one, or the cheapest fast model the user can already use. */

import type { Api, Model } from "@earendil-works/pi-ai";

export interface ModelSource {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAll(): Model<Api>[];
	getAvailable(): Model<Api>[];
	hasConfiguredAuth(model: Model<Api>): boolean;
}

export interface PickedModel {
	model: Model<Api> | undefined;
	/** How it was chosen, for `/citation-guard status`. */
	how: "configured" | "auto" | "session";
	warning?: string;
}

/** Name fragments of the small / fast tier of the common model families. */
const FAST_NAME = /haiku|flash|mini|nano|lite|small|instant|fast|spark|turbo/i;
/** Fast-sounding names that are not chat models to judge text with. */
const NOT_A_JUDGE = /embed|whisper|tts|audio|image|vision-only|guard|moderation|rerank/i;

function price(m: Model<Api>): number {
	const c = m.cost;
	return (c?.input ?? 0) + (c?.output ?? 0);
}

function safe<T>(fn: () => T, fallback: T): T {
	try {
		return fn();
	} catch {
		return fallback;
	}
}

/** Highest version number in a model id, to prefer `haiku-5-5` over `haiku-4-5` at equal price. */
function version(id: string): number {
	const m = /(\d+)[.-](\d+)(?!\d)/.exec(id.replace(/\d{6,}/g, ""));
	return m ? Number(m[1]) + Number(m[2]) / 100 : 0;
}

/**
 * Order of preference for automatic choice:
 *  1. fast-tier models of the session's provider (same login, same network path),
 *  2. fast-tier models of any other usable provider,
 *  3. the session model.
 * `scoped` (the user's `enabledModels`) narrows the pool when it contains a fast-tier model.
 */
export function pickGroundingModel(
	cfg: { provider: string | null; model: string | null },
	source: ModelSource,
	sessionModel: Model<Api> | undefined,
	scoped: readonly Model<Api>[] = [],
): PickedModel {
	let warning: string | undefined;
	if (cfg.model) {
		const label = `${cfg.provider ?? "*"}/${cfg.model}`;
		const found = safe(
			() => (cfg.provider ? source.find(cfg.provider, cfg.model!) : source.getAll().find((m) => m.id === cfg.model)),
			undefined,
		);
		if (!found) warning = `grounding model "${label}" not found; choosing one automatically`;
		else if (!safe(() => source.hasConfiguredAuth(found), false)) warning = `grounding model "${label}" has no configured auth; choosing one automatically`;
		else return { model: found, how: "configured" };
	} else if (cfg.provider) {
		warning = "grounding.model is required when grounding.provider is set; choosing one automatically";
	}

	const usable = (m: Model<Api>) => FAST_NAME.test(m.id) && !NOT_A_JUDGE.test(m.id) && safe(() => source.hasConfiguredAuth(m), false);
	const scopedFast = scoped.filter(usable);
	const pool = scopedFast.length > 0 ? scopedFast : safe(() => source.getAvailable(), []).filter(usable);
	const rank = (m: Model<Api>): [number, number, number] => [m.provider === sessionModel?.provider ? 0 : 1, price(m), -version(m.id)];
	const best = [...pool].sort((a, b) => {
		const ra = rank(a);
		const rb = rank(b);
		return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2];
	})[0];
	if (best) return { model: best, how: "auto", ...(warning ? { warning } : {}) };
	return { model: sessionModel, how: "session", ...(warning ? { warning } : {}) };
}
