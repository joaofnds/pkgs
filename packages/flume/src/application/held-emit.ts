import { Deadline } from "../mechanism/deadline";
import { CancelTimer } from "../ports/clock";
import { EmittedEvent } from "../ports/emitted-event";
import { isPublishFailure, PublishFailure } from "../ports/publish-failure";
import { PublishUnknownError } from "../ports/publish-unknown-error";
import { isOutage } from "./is-outage";

export interface FailedEmit {
	readonly event: EmittedEvent;
	readonly bytes: number;
	readonly failure: PublishFailure;
	resend(hold: Deadline): Promise<void>;
}

export type ResendOutcome = "settled" | "still-failing";

export class HeldEmit {
	private readonly outcome = Promise.withResolvers<void>();
	private failure: PublishFailure;
	private isExpired = false;

	constructor(
		private readonly emit: FailedEmit,
		private readonly hold: Deadline,
	) {
		this.failure = emit.failure;
	}

	get stored(): Promise<void> {
		return this.outcome.promise;
	}

	get expired(): boolean {
		return this.isExpired;
	}

	onExpiry(wake: () => void): CancelTimer {
		return this.hold.onExpiry(() => {
			this.isExpired = true;
			wake();
		});
	}

	giveUp(): void {
		this.outcome.reject(this.failure);
	}

	async resend(): Promise<ResendOutcome> {
		try {
			await this.emit.resend(this.hold);
		} catch (error) {
			return this.afterFailing(error);
		}

		this.outcome.resolve();

		return "settled";
	}

	private afterFailing(error: unknown): ResendOutcome {
		if (!isPublishFailure(error)) {
			this.outcome.reject(error);
			return "settled";
		}

		this.failure = this.withEarlierDoubt(error);
		if (isOutage(error)) return "still-failing";

		this.giveUp();

		return "settled";
	}

	private withEarlierDoubt(latest: PublishFailure): PublishFailure {
		if (
			!(this.failure instanceof PublishUnknownError) ||
			latest instanceof PublishUnknownError
		) {
			return latest;
		}

		return new PublishUnknownError("unclassified", this.emit.event, latest);
	}
}
