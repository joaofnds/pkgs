import { CancelTimer, Clock } from "../ports/clock";
import { AttemptDelivery } from "./attempt-delivery";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { HandlerEnding } from "./handler-outcome";
import { LeaseExtender } from "./lease-extender";

interface CutRun {
	readonly status: "cut";
	readonly cause: unknown;
}

export class HandlerRun {
	private readonly aborting = new AbortController();
	readonly signal: AbortSignal = this.aborting.signal;
	private readonly cutting = Promise.withResolvers<CutRun>();
	private readonly cancelDeadline: CancelTimer;
	private exceeded?: DeadlineExceededError;

	constructor(
		private readonly delivery: AttemptDelivery,
		clock: Clock,
		private readonly extension: LeaseExtender,
	) {
		const { sub, signal, cutoff } = delivery;

		this.cancelDeadline = clock.after(sub.handlerDeadlineMs, () => {
			this.exceeded = new DeadlineExceededError({
				operation: "handler",
				deadlineMs: sub.handlerDeadlineMs,
			});
			this.abort(this.exceeded);
		});

		signal.addEventListener("abort", this.onStop);
		cutoff.addEventListener("abort", this.onCut);

		extension.hold();
	}

	async ended(
		handling: Promise<HandlerEnding>,
	): Promise<HandlerEnding | CutRun> {
		const ending = await Promise.race([handling, this.cutting.promise]);

		this.release();

		if (ending.status === "cut" || this.exceeded === undefined) return ending;

		return { status: "failed", cause: this.exceeded };
	}

	private release(): void {
		const { signal, cutoff } = this.delivery;

		this.extension.release();
		this.cancelDeadline();
		signal.removeEventListener("abort", this.onStop);
		cutoff.removeEventListener("abort", this.onCut);
	}

	private readonly onStop = (): void => {
		this.abort(this.delivery.signal.reason);
	};

	private readonly onCut = (): void => {
		const cause: unknown = this.delivery.cutoff.reason;

		this.abort(cause);
		this.cutting.resolve({ status: "cut", cause });
	};

	private abort(reason: unknown): void {
		this.extension.release();
		this.aborting.abort(reason);
	}
}
