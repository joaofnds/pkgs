import { BrokerClosedError, Clock, Random } from "@joaofnds/flume";
import { pause, retryUntilAborted } from "@joaofnds/flume/adapter";

import { RedialDelay } from "./redial-delay";
import { RedisLiveness } from "./redis-liveness";
import { requireServingWithin } from "./require-serving";
import { CheckedConnection } from "./require-writable";

export interface LinkedConnection extends CheckedConnection {
	readonly isReady: boolean;
	connect(): Promise<unknown>;
	destroy(): void;
	ping(): Promise<unknown>;
	on(event: "connect" | "error", listener: (cause: unknown) => void): unknown;
	off(event: "connect", listener: () => void): unknown;
}

export interface RedisLinkOptions<Connection> {
	readonly connection: Connection;
	readonly name: string;
	readonly clock: Clock;
	readonly random: Random;
	readonly answerWithinMs: number;
	readonly isPermanent: (cause: unknown) => boolean;
}

export class RedisLink<Connection extends LinkedConnection = LinkedConnection> {
	readonly name: string;
	readonly connection: Connection;
	private readonly clock: Clock;
	private readonly random: Random;
	private readonly answerWithinMs: number;
	private readonly isPermanent: (cause: unknown) => boolean;
	private readonly liveness: RedisLiveness;
	private readonly redialDelay: RedialDelay;
	private readonly readied: (() => void)[] = [];
	private readonly losses: ((cause: unknown) => void)[] = [];
	private readonly failedDials: ((cause: unknown) => void)[] = [];
	private closing = new AbortController();
	private settling: Promise<unknown> = Promise.resolve();
	private established = false;
	private lastDialFailure: unknown;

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

	get isOpen(): boolean {
		return this.established && this.connection.isReady;
	}

	get dialFailure(): unknown {
		return this.lastDialFailure;
	}

	onReady(listener: () => void): void {
		this.readied.push(listener);
	}

	onLost(listener: (cause: unknown) => void): void {
		this.losses.push(listener);
	}

	onDialFailed(listener: (cause: unknown) => void): void {
		this.failedDials.push(listener);
	}

	async connect(signal: AbortSignal): Promise<void> {
		this.closing = new AbortController();
		this.lastDialFailure = undefined;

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

	async close(): Promise<void> {
		if (this.isOpen) {
			this.releaseOnceAnswered();
		} else if (!this.closing.signal.aborted) {
			this.halt(new BrokerClosedError());
		}
		await this.settling;
	}

	async end(): Promise<void> {
		this.halt(new BrokerClosedError());
		await this.settling;
	}

	private releaseOnceAnswered(): void {
		this.established = false;
		this.closing.abort(new BrokerClosedError());
		this.settling = Promise.allSettled([
			this.settling,
			this.connection.ping(),
		]).then(() => this.release());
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
		this.lastDialFailure = undefined;
		this.redialDelay.opened();
		this.liveness.start();

		for (const ready of this.readied) ready();
	}

	private lose(cause: unknown): void {
		if (!this.established || this.connection.isReady) return;

		this.established = false;
		this.liveness.stop();

		for (const lost of this.losses) lost(cause);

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
		const signal = this.closing.signal;
		const waited =
			afterMs === 0
				? Promise.resolve()
				: pause(afterMs, { clock: this.clock, signals: [signal] });
		const due = Promise.all([this.settling, waited]);
		const connected = retryUntilAborted({
			attempt: async () => {
				await due;

				signal.throwIfAborted();

				await this.dial(signal);
			},
			isPermanent,
			failed: (cause) => {
				this.lastDialFailure = cause;

				for (const dialFailed of this.failedDials) dialFailed(cause);
			},
			clock: this.clock,
			random: this.random,
			signal,
		});

		this.settling = Promise.allSettled([connected]);

		return connected;
	}

	private async dial(ended: AbortSignal): Promise<void> {
		const closeIfEnded = () => {
			if (ended.aborted) this.connection.destroy();
		};

		this.connection.on("connect", closeIfEnded);

		try {
			await this.connection.connect();
			await requireServingWithin(this.answerWithinMs, {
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
