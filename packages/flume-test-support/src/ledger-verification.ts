import { CancelTimer, Clock } from "@joaofnds/flume";
import { Deadline } from "@joaofnds/flume/adapter";

import { LostEventsError } from "./lost-events-error";
import { UnquietLedgerError } from "./unquiet-ledger-error";

type MissingEvents = ReadonlyMap<string, readonly string[]>;

export class LedgerVerification {
	private readonly outcome = Promise.withResolvers<void>();
	private readonly cancelDeadline: CancelTimer;
	private readonly quietFor: number;
	private quiet?: { readonly end: Deadline; readonly cancel: CancelTimer };
	private settled = false;

	constructor(
		private readonly clock: Clock,
		private readonly missing: () => MissingEvents,
		bounds: { readonly within: number; readonly quietFor: number },
	) {
		this.quietFor = bounds.quietFor;
		this.cancelDeadline = clock.after(bounds.within, () => this.expire());
		this.check();
	}

	get result(): Promise<void> {
		return this.outcome.promise;
	}

	check(): void {
		if (this.settled) return;

		this.judge((missing) => this.awaitQuiet(missing));
	}

	private awaitQuiet(missing: MissingEvents): void {
		if (missing.size > 0) {
			this.interruptQuiet();
			return;
		}

		if (this.quietFor === 0) {
			this.settle(() => this.outcome.resolve());
			return;
		}

		this.quiet ??= this.beginQuiet();
	}

	private beginQuiet(): {
		readonly end: Deadline;
		readonly cancel: CancelTimer;
	} {
		const end = new Deadline(this.clock, this.quietFor);
		const cancel = end.onExpiry(() =>
			this.settle(() => this.outcome.resolve()),
		);

		return { end, cancel };
	}

	private expire(): void {
		this.judge((missing) => this.conclude(missing));
	}

	private conclude(missing: MissingEvents): void {
		if (missing.size > 0) {
			this.settle(() => this.outcome.reject(new LostEventsError(missing)));
			return;
		}

		if (this.quiet?.end.passed) {
			this.settle(() => this.outcome.resolve());
			return;
		}

		this.settle(() =>
			this.outcome.reject(new UnquietLedgerError(this.quietFor)),
		);
	}

	private judge(verdict: (missing: MissingEvents) => void): void {
		try {
			verdict(this.missing());
		} catch (violation) {
			this.settle(() => this.outcome.reject(violation));
		}
	}

	private interruptQuiet(): void {
		this.quiet?.cancel();
		this.quiet = undefined;
	}

	private settle(complete: () => void): void {
		if (this.settled) return;

		this.settled = true;
		this.cancelDeadline();
		this.interruptQuiet();
		complete();
	}
}
