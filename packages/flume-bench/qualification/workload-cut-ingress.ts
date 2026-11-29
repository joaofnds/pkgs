import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { measuredCutPacing } from "./workload-pacing";

/** An operator chooses when to end the continuous ingress. Count elapsed reference slots independently of calls. */
export class CutIngress {
	readonly started = performance.now();
	private readonly offsets: number[] = [];
	private stopping?: number;
	private end?: number;
	constructor(private readonly rate: number) {}

	// The operator owns the cut and cleanup. Surface failures to its current
	// observation without leaving a rejected producer promise while it waits.
	async pump(issue: () => void, failure: AbortController) {
		try {
			while (await this.next()) {
				if (failure.signal.aborted) break;
				issue();
			}
		} catch (cause) {
			failure.abort(cause);
		}
	}

	async next() {
		const interval = 1000 / this.rate;
		const due = this.started + this.offsets.length * interval;
		const eighthLast = this.offsets.at(-8);
		const eligible = Math.max(
			due,
			eighthLast === undefined ? due : this.started + eighthLast + interval,
		);
		let yielded = false;
		for (;;) {
			const now = performance.now();
			if (
				this.stopping !== undefined &&
				(due >= now || now - this.stopping >= 1000)
			) {
				this.end = now;
				return false;
			}
			if (now >= eligible && (yielded || this.offsets.length === 0))
				return true;
			// A ready promise only runs microtasks. Give the broker sockets and the
			// independent fault controller an event-loop turn even when behind.
			await delay(Math.max(1, eligible - now));
			yielded = true;
		}
	}

	record() {
		const now = performance.now();
		this.offsets.push(now - this.started);
		return now;
	}

	stop() {
		this.stopping ??= performance.now();
	}

	report(maxCount: number) {
		assert.ok(this.end !== undefined);
		const sample = measuredCutPacing(
			this.offsets,
			this.end - this.started,
			this.rate,
			maxCount,
		);
		const { offerOffsetsMs, ...summary } = sample;
		assert.ok(offerOffsetsMs.every((offset) => offset < sample.endMs));
		assert.ok(
			sample.catchUpLimit === 8 && sample.valid,
			`invalid cut ingress: ${JSON.stringify(summary)}`,
		);
		return sample;
	}
}
