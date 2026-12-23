import { CancelTimer, Clock } from "@joaofnds/flume";
import { ErrorReply } from "redis";
import { ReadOnlyServerError } from "./read-only-server-error";
import { CheckedConnection, requireWritable } from "./require-writable";
import { ServerUnresponsiveError } from "./server-unresponsive-error";

export const CHECK_INTERVAL_MS = 3_000;

export interface RedisLivenessOptions {
	readonly connection: CheckedConnection;
	readonly clock: Clock;
	/** How long the server may leave a check unanswered. */
	readonly answerWithinMs: number;
	/** Takes the one failure that ends the watch. */
	readonly failed: (failure: Error) => void;
}

/**
 * Tells when the server of a connection stops answering or stops taking
 * writes. The driver's own socket timeout counts each write as life, so on its
 * own it never closes a dead connection the service keeps writing to.
 */
export class RedisLiveness {
	private readonly connection: CheckedConnection;
	private readonly clock: Clock;
	private readonly answerWithinMs: number;
	private readonly failed: (failure: Error) => void;
	private watching = false;
	private cancelTimer?: CancelTimer;

	constructor(options: RedisLivenessOptions) {
		this.connection = options.connection;
		this.clock = options.clock;
		this.answerWithinMs = options.answerWithinMs;
		this.failed = options.failed;
	}

	start(): void {
		this.watching = true;
		this.rest();
	}

	stop(): void {
		this.watching = false;
		this.cancelTimer?.();
	}

	private rest(): void {
		this.wait(CHECK_INTERVAL_MS, () => void this.ask());
	}

	private async ask(): Promise<void> {
		this.wait(this.answerWithinMs, () =>
			this.fail(new ServerUnresponsiveError(this.answerWithinMs)),
		);
		try {
			await requireWritable(this.connection);
		} catch (cause) {
			if (cause instanceof ReadOnlyServerError) {
				this.fail(cause);
				return;
			}

			// An error reply is an answer too, and only a broken connection gives none.
			if (!(cause instanceof ErrorReply)) return;
		}
		if (this.watching) this.rest();
	}

	private fail(failure: Error): void {
		if (!this.watching) return;

		this.stop();
		this.failed(failure);
	}

	private wait(ms: number, then: () => void): void {
		this.cancelTimer?.();
		this.cancelTimer = this.clock.after(ms, then);
	}
}
