import {
	ConsumerFailureReason,
	ConsumerLifetime,
	ConsumerTerms,
	DeliveredMessage,
	DeliveryMode,
	FlumeInstance,
	PreparedConsumer,
	reconnectDelayMs,
	Subscription,
	TopologyLostError,
} from "@joaofnds/flume";
import { RedeliveryCheck } from "./redelivery-check";
import {
	READ_BLOCK_MS,
	RedisConnection,
	RedisReadingConnection,
} from "./redis-connection";
import { RedisDeliveredMessage } from "./redis-delivered-message";
import { RedisLink } from "./redis-link";
import { positionOf } from "./redis-position";
import { RedisRoute } from "./redis-route";
import { RedisTransactions } from "./redis-transactions";
import { isErrorCode, isPermanentReply } from "./reply-codes";

export interface RedisConsumerOptions {
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	/** Connected already, and ended by the consumer. */
	readonly reading: RedisLink<RedisReadingConnection>;
	readonly control: RedisConnection;
	readonly transactions: RedisTransactions;
	readonly instance: FlumeInstance;
}

export class RedisConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly topic: RedisRoute;
	private readonly redrive?: RedisRoute;
	private readonly routes: readonly RedisRoute[];
	private readonly inFlight = new Set<Promise<void>>();
	private readonly stopped = Promise.withResolvers<void>();
	private reopened = Promise.withResolvers<void>();
	private reads?: Promise<void>;
	private readerId?: number;
	private failedReads = 0;
	private stopping = false;

	private readonly sub: Subscription;
	private readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	private readonly reading: RedisLink<RedisReadingConnection>;
	private readonly reader: RedisReadingConnection;
	private readonly control: RedisConnection;
	private readonly instance: FlumeInstance;
	private readonly redeliveries: RedeliveryCheck;

	constructor(options: RedisConsumerOptions) {
		const { sub, terms, reading, control, transactions, instance } = options;
		const reader = reading.connection;

		this.sub = sub;
		this.deliver = options.deliver;
		this.reading = reading;
		this.reader = reader;
		this.control = control;
		this.instance = instance;
		this.redeliveries = new RedeliveryCheck(instance.clock);
		const context = {
			sub,
			position: positionOf(sub, instance.id),
			terms,
			reader,
			control,
			transactions,
			instance,
			lost: (cause: TopologyLostError) => this.end("lost", cause),
			refused: (cause: unknown) => this.end("failed", cause),
			sweepFailed: (cause: unknown) => this.owner.sweepFailed(cause),
		};

		this.topic = new RedisRoute("topic", context);
		if (sub.delivery === DeliveryMode.Competing)
			this.redrive = new RedisRoute("redrive", context);
		this.routes = this.redrive ? [this.redrive, this.topic] : [this.topic];

		reading.observe({
			ready: () => {
				this.readerId = undefined;
				this.reopened.resolve();
				this.reopened = Promise.withResolvers<void>();
			},
		});
	}

	async activate(): Promise<void> {
		this.owner.run();
		this.reads = this.read();
	}

	async stop(): Promise<void> {
		this.stopping = true;
		this.stopped.resolve();
		// Closing the socket alone leaves the read waiting on the server
		// until it sees the close, and an entry added meanwhile is handed to
		// this departed reader and waits out the lease.
		await this.unblockReader();
		await this.reading.end();

		await this.reads;
		await Promise.all(this.inFlight);
		await Promise.all(this.routes.map((route) => route.stop()));
		if (this.sub.delivery === DeliveryMode.Broadcast)
			await this.topic.deletePosition();
		this.owner.stop();
	}

	private async read(): Promise<void> {
		while (!this.stopping) {
			const free = this.sub.slots - this.inFlight.size;

			if (!this.reading.isOpen)
				await Promise.race([this.reopened.promise, this.stopped.promise]);
			else if (free === 0) await Promise.race(this.inFlight);
			else await this.readInto(free);
		}
	}

	private async readInto(free: number): Promise<void> {
		try {
			await this.readOnce(free);
			this.failedReads = 0;
		} catch (cause) {
			await this.recover(cause);
		}
	}

	private async recover(cause: unknown): Promise<void> {
		if (isErrorCode(cause, "NOGROUP"))
			return this.end("lost", new TopologyLostError(cause));

		if (isPermanentReply(cause)) return this.end("failed", cause);

		if (!this.reading.isOpen) return;

		const delayMs = reconnectDelayMs(this.instance.random, this.failedReads);

		this.failedReads += 1;
		this.owner.readFailed(cause);

		await this.pause(delayMs);
	}

	/** A read that skips the check waits only until the check is due, since a longer one would put it off. */
	private async readOnce(free: number): Promise<void> {
		const { dueInMs } = this.redeliveries;
		if (dueInMs > 0) {
			await this.readTopic({ free, blockMs: dueInMs });

			return;
		}

		const left = await this.takeRedeliveries(free);
		if (left > 0) await this.readTopic({ free: left, blockMs: READ_BLOCK_MS });
	}

	private async takeRedeliveries(free: number): Promise<number> {
		let left = free;

		for (const route of this.routes) {
			if (left > 0) left -= this.dispatchAll(await route.claim(left));
		}

		if (left > 0 && this.redrive)
			left -= this.dispatchAll(await this.redrive.readNew(left, {}));
		if (left > 0) this.redeliveries.checked();

		return left;
	}

	private async unblockReader(): Promise<void> {
		const { readerId } = this;
		if (readerId === undefined) return;

		if (!this.reading.isOpen || !this.control.isReady) return;

		await this.control
			.clientUnblock(readerId)
			.catch((cause) => this.owner.readFailed(cause));
	}

	private async pause(delayMs: number): Promise<void> {
		const woken = Promise.withResolvers<void>();
		const cancel = this.instance.clock.after(delayMs, woken.resolve);

		await Promise.race([
			woken.promise,
			this.reopened.promise,
			this.stopped.promise,
		]);
		cancel();
	}

	private end(reason: ConsumerFailureReason, cause: unknown): void {
		if (this.stopping) return;

		this.stopping = true;
		void this.reading.end();
		for (const route of this.routes) void route.stop();
		this.owner.fail(reason, cause);
	}

	private async readTopic({
		free,
		blockMs,
	}: {
		readonly free: number;
		readonly blockMs: number;
	}): Promise<void> {
		this.readerId ??= await this.reader.clientId();
		this.dispatchAll(await this.topic.readNew(free, { BLOCK: blockMs }));
	}

	private dispatchAll(batch: readonly RedisDeliveredMessage[]): number {
		for (const msg of batch) this.dispatch(msg);

		return batch.length;
	}

	private dispatch(msg: RedisDeliveredMessage): void {
		const delivery = this.deliver(msg)
			.catch(() => {})
			.finally(() => this.inFlight.delete(delivery));

		this.inFlight.add(delivery);
	}
}
