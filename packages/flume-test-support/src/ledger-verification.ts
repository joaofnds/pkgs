import { CancelTimer, Clock } from "@joaofnds/flume";
import { LostEventsError } from "./lost-events-error";
import { UnquietLedgerError } from "./unquiet-ledger-error";

export type MissingEvents = () => ReadonlyMap<string, readonly string[]>;

export class LedgerVerification {
	private readonly outcome = Promise.withResolvers<void>();
	private readonly cancelDeadline: CancelTimer;
	private readonly quietFor: number;
	private quiet?: { readonly since: number; readonly cancel: CancelTimer };
	private settled = false;

	constructor(
		private readonly clock: Clock,
		private readonly missing: MissingEvents,
		bounds: { within: number; quietFor: number },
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

		const missing = this.unhandled();
		if (missing === undefined) return;

		if (missing.size > 0) {
			this.interruptQuiet();
			return;
		}

		if (this.quietFor === 0) {
			this.settle(() => this.outcome.resolve());
			return;
		}

		this.quiet ??= {
			since: this.clock.monotonicNow(),
			cancel: this.clock.after(this.quietFor, () =>
				this.settle(() => this.outcome.resolve()),
			),
		};
	}

	private expire(): void {
		const missing = this.unhandled();
		if (missing === undefined) return;

		if (missing.size > 0) {
			this.settle(() => this.outcome.reject(new LostEventsError(missing)));
			return;
		}

		if (this.quietElapsed()) {
			this.settle(() => this.outcome.resolve());
			return;
		}

		this.settle(() =>
			this.outcome.reject(new UnquietLedgerError(this.quietFor)),
		);
	}

	private quietElapsed(): boolean {
		return (
			this.quiet !== undefined &&
			this.clock.monotonicNow() - this.quiet.since >= this.quietFor
		);
	}

	private unhandled(): ReadonlyMap<string, readonly string[]> | undefined {
		try {
			return this.missing();
		} catch (violation) {
			this.settle(() => this.outcome.reject(violation));
			return undefined;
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
