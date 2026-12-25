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
			this.exceeded = this.deadlineExceeded();
			this.abort(this.exceeded);
		});

		signal.addEventListener("abort", this.onStop);
		cutoff.addEventListener("abort", this.onCut);

		extension.hold();

		if (signal.aborted) this.onStop();

		if (cutoff.aborted) this.onCut();
	}

	async ended(
		handling: Promise<HandlerEnding>,
	): Promise<HandlerEnding | CutRun> {
		const ending = await Promise.race([handling, this.cutting.promise]);

		this.release();

		if (ending.status === "cut" || ending.status === "permanent") return ending;

		if (this.exceeded === undefined) return ending;

		if (ending.status === "returned" || ending.cause === this.exceeded) {
			return { status: "failed", cause: this.exceeded };
		}

		return { status: "failed", cause: this.deadlineExceeded(ending.cause) };
	}

	private deadlineExceeded(cause?: unknown): DeadlineExceededError {
		return new DeadlineExceededError({
			operation: "handler",
			deadlineMs: this.delivery.sub.handlerDeadlineMs,
			cause,
		});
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
