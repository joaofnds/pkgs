import { CancelTimer, Clock } from "@joaofnds/flume";
import { ErrorReply } from "redis";

export const PING_INTERVAL_MS = 3_000;

export interface PingedConnection {
	ping(): Promise<unknown>;
}

export interface RedisLivenessOptions {
	readonly connection: PingedConnection;
	readonly clock: Clock;
	/** How long the server may leave a ping unanswered. */
	readonly answerWithinMs: number;
	readonly unanswered: () => void;
}

/**
 * Tells when the server of a connection stops answering. The driver's own
 * socket timeout counts each write as life, so on its own it never closes a
 * dead connection the service keeps writing to.
 */
export class RedisLiveness {
	private readonly connection: PingedConnection;
	private readonly clock: Clock;
	private readonly answerWithinMs: number;
	private readonly unanswered: () => void;
	private watching = false;
	private cancelTimer?: CancelTimer;

	constructor(options: RedisLivenessOptions) {
		this.connection = options.connection;
		this.clock = options.clock;
		this.answerWithinMs = options.answerWithinMs;
		this.unanswered = options.unanswered;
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
		this.wait(PING_INTERVAL_MS, () => void this.ask());
	}

	private async ask(): Promise<void> {
		this.wait(this.answerWithinMs, this.unanswered);
		const answered = await this.answered();

		if (answered && this.watching) this.rest();
	}

	/** An error reply is an answer too, and only a broken connection gives none. */
	private async answered(): Promise<boolean> {
		try {
			await this.connection.ping();
			return true;
		} catch (cause) {
			return cause instanceof ErrorReply;
		}
	}

	private wait(ms: number, then: () => void): void {
		this.cancelTimer?.();
		this.cancelTimer = this.clock.after(ms, then);
	}
}
