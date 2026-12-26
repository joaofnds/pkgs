import { jitteredPeriodMs } from "../mechanism/jittered-period";
import { pause } from "../mechanism/pause";
import { Clock } from "../ports/clock";
import { Random } from "../ports/random";
import { HeldEmit, ResendOutcome } from "./held-emit";

const RESEND_PERIOD_MS = 1_000;
const MAX_RESENT_AT_ONCE = 256;

export interface WaitingEmitsOptions {
	readonly clock: Clock;
	readonly random: Random;
	readonly closed: AbortSignal;
	emptied(): void;
}

export class WaitingEmits {
	private readonly emits = new Set<HeldEmit>();

	constructor(private readonly options: WaitingEmitsOptions) {}

	add(emit: HeldEmit): void {
		this.emits.add(emit);
	}

	giveUp(emit: HeldEmit): void {
		if (this.emits.delete(emit)) emit.giveUp();
	}

	giveUpAll(): void {
		for (const emit of this.emits) this.giveUp(emit);
	}

	async resendUntilNoneWaits(): Promise<void> {
		let atOnce = 1;

		await this.pause();

		while (this.emits.size > 0) {
			const outcomes = await this.resendNext(atOnce);

			if (outcomes.includes("still-failing")) {
				atOnce = 1;
				await this.pause();
			} else {
				atOnce = Math.min(atOnce * 2, MAX_RESENT_AT_ONCE);
			}
		}

		this.options.emptied();
	}

	private resendNext(count: number): Promise<ResendOutcome[]> {
		const next = Array.from(this.emits.values().take(count));

		return Promise.all(next.map((emit) => this.resend(emit)));
	}

	private async resend(emit: HeldEmit): Promise<ResendOutcome> {
		this.emits.delete(emit);

		const outcome = await emit.resend();
		if (outcome === "settled") return outcome;

		if (emit.expired || this.options.closed.aborted) {
			emit.giveUp();
		} else {
			this.emits.add(emit);
		}

		return outcome;
	}

	private pause(): Promise<void> {
		const { clock, random, closed } = this.options;

		return pause(jitteredPeriodMs(random, RESEND_PERIOD_MS), {
			clock,
			signals: [closed],
		});
	}
}
