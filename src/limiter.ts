/** Runs at most `limit` tasks at a time, in arrival order. */
export class Limiter {
	private active = 0;
	private readonly waiting: (() => void)[] = [];
	private readonly limit: number;

	constructor(limit: number) {
		this.limit = Math.max(1, limit);
	}

	async run<T>(fn: () => Promise<T>): Promise<T> {
		if (this.active >= this.limit) {
			// The finishing task hands its slot over, so `active` already counts this one when it wakes.
			await new Promise<void>((resume) => this.waiting.push(resume));
		} else {
			this.active++;
		}
		try {
			return await fn();
		} finally {
			const next = this.waiting.shift();
			if (next) next();
			else this.active--;
		}
	}
}
