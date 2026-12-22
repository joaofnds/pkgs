import { CancelTimer, Clock } from "@joaofnds/flume";
import { ErrorReply } from "redis";

export const PING_INTERVAL_MS = 3_000;

export interface WatchedConnection {
	readonly isReady: boolean;
	ping(): Promise<unknown>;
	destroy(): void;
	connect(): Promise<unknown>;
	on(event: "ready" | "end", listener: () => void): unknown;
}

export interface RedisLivenessOptions {
	readonly connection: WatchedConnection;
	readonly clock: Clock;
	/** How long the server may leave a ping unanswered. */
	readonly answerWithinMs: number;
}

/**
 * Dials a connection again once its server stops answering. The driver's own
 * socket timeout counts each write as life, so on its own it never closes a
 * dead connection the service keeps writing to.
 */
export class RedisLiveness {
	private readonly connection: WatchedConnection;
	private readonly clock: Clock;
	private readonly answerWithinMs: number;
	private cancelTimer?: CancelTimer;

	constructor(options: RedisLivenessOptions) {
		this.connection = options.connection;
		this.clock = options.clock;
		this.answerWithinMs = options.answerWithinMs;
	}

	watch(): void {
		this.connection.on("ready", () => this.rest());
		this.connection.on("end", () => this.cancelTimer?.());
	}

	private rest(): void {
		this.cancelTimer?.();
		this.cancelTimer = this.clock.after(PING_INTERVAL_MS, () => {
			if (this.connection.isReady) void this.ask();
		});
	}

	private async ask(): Promise<void> {
		const cancelLimit = this.clock.after(this.answerWithinMs, () =>
			this.redial(),
		);
		const answered = await this.answered();
		cancelLimit();

		if (answered) this.rest();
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

	private redial(): void {
		this.connection.destroy();
		this.connection.connect().catch(() => {});
	}
}
