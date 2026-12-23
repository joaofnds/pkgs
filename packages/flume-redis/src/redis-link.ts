import {
	BrokerClosedError,
	Clock,
	dialUntilConnected,
	pause,
	Random,
} from "@joaofnds/flume";
import { RedialDelay } from "./redial-delay";
import { RedisLiveness } from "./redis-liveness";
import { CheckedConnection, requireWritableWithin } from "./require-writable";

export interface LinkedConnection extends CheckedConnection {
	readonly isReady: boolean;
	connect(): Promise<unknown>;
	destroy(): void;
	ping(): Promise<unknown>;
	on(event: "connect" | "error", listener: (cause: unknown) => void): unknown;
	off(event: "connect", listener: () => void): unknown;
}

export interface LinkObserver {
	ready?(): void;
	lost?(cause: unknown): void;
	dialFailed?(cause: unknown): void;
}

export interface RedisLinkOptions<Connection> {
	/** A client of the driver that never dials again on its own. */
	readonly connection: Connection;
	readonly name: string;
	readonly clock: Clock;
	readonly random: Random;
	/** How long the server may leave a check unanswered. */
	readonly answerWithinMs: number;
	/** Whether another dial cannot fix the failure of a `connect`, such as a refused password. */
	readonly isPermanent: (cause: unknown) => boolean;
}

/**
 * One connection to a server that takes writes, dialled again each time it is
 * lost until the link ends. The driver's own redial loop can neither be ended nor awaited: a
 * client destroyed while it dials connects all the same.
 */
export class RedisLink<Connection extends LinkedConnection = LinkedConnection> {
	readonly name: string;
	readonly connection: Connection;
	private readonly clock: Clock;
	private readonly random: Random;
	private readonly answerWithinMs: number;
	private readonly isPermanent: (cause: unknown) => boolean;
	private readonly liveness: RedisLiveness;
	private readonly redialDelay: RedialDelay;
	private readonly observers: LinkObserver[] = [];
	private closing = new AbortController();
	/** The dial or close in progress, which the next dial waits for. */
	private settling: Promise<unknown> = Promise.resolve();
	private established = false;

	constructor(options: RedisLinkOptions<Connection>) {
		this.name = options.name;
		this.connection = options.connection;
		this.clock = options.clock;
		this.random = options.random;
		this.answerWithinMs = options.answerWithinMs;
		this.isPermanent = options.isPermanent;
		this.redialDelay = new RedialDelay(options.clock, options.random);
		this.liveness = new RedisLiveness({
			connection: options.connection,
			clock: options.clock,
			answerWithinMs: options.answerWithinMs,
			failed: (failure) => {
				this.connection.destroy();
				this.lose(failure);
			},
		});

		this.connection.on("error", (cause) => this.lose(cause));
	}

	/** Whether the connection is open to a server that took writes when last asked. */
	get isOpen(): boolean {
		return this.established && this.connection.isReady;
	}

	observe(observer: LinkObserver): void {
		this.observers.push(observer);
	}

	/**
	 * Rejects with a permanent failure, and with `BrokerClosedError` once the
	 * link ends. A signal that aborts meanwhile ends the link, and the connect
	 * rejects with the signal's reason once a dial in flight has closed.
	 */
	async connect(
		signal: AbortSignal = new AbortController().signal,
	): Promise<void> {
		this.closing = new AbortController();
		const abort = () => this.halt(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		try {
			await this.dialUntilReady({ isPermanent: this.isPermanent, afterMs: 0 });
			signal.throwIfAborted();
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}

	/**
	 * Ends the link once the server has answered everything sent before. A link that is not open
	 * waits for no answer, only for a dial in flight to close, which takes its connect timeout when
	 * nothing answers the dial.
	 */
	async close(): Promise<void> {
		if (!this.isOpen) return this.end();

		this.closing.abort(new BrokerClosedError());
		this.settling = Promise.allSettled([
			this.settling,
			this.connection.ping(),
		]).then(() => this.release());
		await this.settling;
	}

	/** Closes the connection at once, and resolves when a dial in flight has closed too. */
	async end(): Promise<void> {
		this.halt(new BrokerClosedError());
		await this.settling;
	}

	private halt(reason: unknown): void {
		this.closing.abort(reason);
		this.release();
	}

	private release(): void {
		this.established = false;
		this.liveness.stop();
		this.connection.destroy();
	}

	private establish(): void {
		this.established = true;
		this.redialDelay.opened();
		this.liveness.start();
		for (const observer of this.observers) observer.ready?.();
	}

	/** The driver reports a failed dial and an error of a ready connection as the same event, and neither is a loss. */
	private lose(cause: unknown): void {
		if (!this.established || this.connection.isReady) return;

		this.established = false;
		this.liveness.stop();
		for (const observer of this.observers) observer.lost?.(cause);
		void this.dialUntilReady({
			isPermanent: () => false,
			afterMs: this.redialDelay.afterLoss(),
		});
	}

	private dialUntilReady({
		isPermanent,
		afterMs,
	}: {
		readonly isPermanent: (cause: unknown) => boolean;
		readonly afterMs: number;
	}): Promise<void> {
		const { clock } = this;
		const { signal } = this.closing;
		const waited =
			afterMs === 0
				? Promise.resolve()
				: pause(afterMs, { clock, signals: [signal] });
		const due = Promise.all([this.settling, waited]);
		const connected = dialUntilConnected({
			dial: async () => {
				await due;
				signal.throwIfAborted();
				await this.dial(signal);
			},
			isPermanent,
			failed: (cause) => {
				for (const observer of this.observers) observer.dialFailed?.(cause);
			},
			clock,
			random: this.random,
			signal,
		});
		this.settling = Promise.allSettled([connected]);
		return connected;
	}

	/** `destroy()` does nothing to a dial whose socket is not open yet, so the dial closes its own once it opens. */
	private async dial(ended: AbortSignal): Promise<void> {
		const closeIfEnded = () => {
			if (ended.aborted) this.connection.destroy();
		};
		this.connection.on("connect", closeIfEnded);
		try {
			await this.connection.connect();
			await requireWritableWithin(this.answerWithinMs, {
				connection: this.connection,
				clock: this.clock,
			});
			ended.throwIfAborted();
		} catch (cause) {
			this.connection.destroy();
			throw cause;
		} finally {
			this.connection.off("connect", closeIfEnded);
		}

		this.establish();
	}
}
