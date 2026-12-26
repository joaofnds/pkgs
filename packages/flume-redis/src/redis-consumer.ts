import {
	ConsumerFailureReason,
	DeliveryMode,
	TopologyLostError,
} from "@joaofnds/flume";
import {
	ConsumerLifetime,
	ConsumerTerms,
	DeliveredMessage,
	DeliverySlots,
	FlumeInstance,
	PreparedConsumer,
	reconnectDelayMs,
	Subscription,
} from "@joaofnds/flume/adapter";

import { RedeliveryCheck } from "./redelivery-check";
import { RedisConnection, RedisReadingConnection } from "./redis-connection";
import { RedisDeliveredMessage } from "./redis-delivered-message";
import { RedisLink } from "./redis-link";
import { positionOf } from "./redis-position";
import { RedisRoute } from "./redis-route";
import { RedisTransactions } from "./redis-transactions";
import { isErrorCode, isPermanentReply } from "./reply-codes";
import { topologyWrite } from "./topology-refusal";

const SHORTEST_BLOCK_MS = 1;

export interface RedisConsumerOptions {
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly reading: RedisLink<RedisReadingConnection>;
	readonly control: RedisConnection;
	readonly transactions: RedisTransactions;
	readonly instance: FlumeInstance;
}

export class RedisConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly topicRoute: RedisRoute;
	private readonly redriveRoute?: RedisRoute;
	private readonly routes: readonly RedisRoute[];
	private readonly slots: DeliverySlots;
	private wake = () => {};
	private reads?: Promise<void>;
	private readerId?: number;
	private failedReads = 0;
	private readonly stopping = new AbortController();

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

		const context = {
			sub,
			position: positionOf(sub, instance.id),
			terms,
			reader,
			control,
			transactions,
			instance,
			stopping: this.stopping.signal,
			lost: (cause: TopologyLostError) => this.end("lost", cause),
			failed: (cause: unknown) => this.fail(cause),
			sweepFailed: (cause: unknown) => this.owner.sweepFailed(cause),
		};

		this.sub = sub;
		this.slots = terms.slots;
		this.deliver = options.deliver;
		this.reading = reading;
		this.reader = reader;
		this.control = control;
		this.instance = instance;
		this.redeliveries = new RedeliveryCheck(instance.clock);
		this.topicRoute = new RedisRoute("topic", context);
		if (sub.delivery === DeliveryMode.Competing) {
			this.redriveRoute = new RedisRoute("redrive", context);
		}
		this.routes = this.redriveRoute
			? [this.redriveRoute, this.topicRoute]
			: [this.topicRoute];

		reading.onReady(() => {
			this.readerId = undefined;
			this.wake();
		});
	}

	async activate(): Promise<void> {
		this.owner.run();
		this.reads = this.read();
	}

	async stop(): Promise<void> {
		this.stopping.abort();
		this.wake();

		await this.unblockReader();
		await this.reads;
		await this.slots.settled();
		await Promise.all(this.routes.map((route) => route.stop()));

		if (this.sub.delivery === DeliveryMode.Broadcast) {
			await this.leavePosition();
		}

		this.owner.stop();
	}

	private async read(): Promise<void> {
		while (!this.stopping.signal.aborted) {
			const free = this.slots.free;
			if (!this.reading.isOpen) {
				await this.untilWoken();
			} else if (free === 0) {
				await this.slots.freed();
			} else {
				await this.readInto(free);
			}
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
		if (this.stopping.signal.aborted) return;

		if (isErrorCode(cause, "NOGROUP")) {
			return this.end(
				"lost",
				new TopologyLostError({ lost: ["messages"], cause }),
			);
		}

		if (isPermanentReply(cause)) return this.fail(cause);

		this.owner.readFailed(cause);

		const delayMs = reconnectDelayMs(this.instance.random, this.failedReads);

		this.failedReads += 1;

		await this.pause(delayMs);
	}

	private async readOnce(free: number): Promise<void> {
		const left =
			this.redeliveries.dueInMs > 0 ? free : await this.takeRedeliveries(free);
		if (left > 0) await this.readTopic(left);
	}

	private async takeRedeliveries(free: number): Promise<number> {
		let left = free;

		for (const route of this.routes) {
			if (left > 0) left -= this.dispatchAll(await route.claim(left));
		}

		if (left > 0 && this.redriveRoute) {
			left -= this.dispatchAll(await this.redriveRoute.readNew(left, {}));
		}

		if (left > 0) this.redeliveries.checked();

		return left;
	}

	private async unblockReader(): Promise<void> {
		const readerId = this.readerId;
		if (readerId === undefined || !this.reading.isOpen) return;
		if (!this.control.isReady) return;

		// A read ends by itself within a second, so a refusal only delays the stop.
		await Promise.allSettled([this.control.clientUnblock(readerId)]);
	}

	private async leavePosition(): Promise<void> {
		if (!this.control.isReady) return;

		try {
			await topologyWrite(this.control, () => this.topicRoute.deletePosition());
		} catch (cause) {
			this.owner.sweepFailed(cause);
		}
	}

	private async pause(delayMs: number): Promise<void> {
		const cancel = this.instance.clock.after(delayMs, () => this.wake());

		await this.untilWoken();

		cancel();
	}

	private async untilWoken(): Promise<void> {
		if (this.stopping.signal.aborted) return;

		const woken = Promise.withResolvers<void>();

		this.wake = woken.resolve;

		await woken.promise;
	}

	private fail(cause: unknown): void {
		this.end(isErrorCode(cause, "NOPERM") ? "permission" : "failed", cause);
	}

	private end(reason: ConsumerFailureReason, cause: unknown): void {
		if (this.stopping.signal.aborted) return;

		this.stopping.abort();
		this.wake();

		for (const route of this.routes) void route.stop();

		this.owner.fail(reason, cause);
	}

	private async readTopic(free: number): Promise<void> {
		this.readerId ??= await this.reader.clientId();

		// BLOCK 0 waits without an end.
		const blockMs = Math.max(SHORTEST_BLOCK_MS, this.redeliveries.dueInMs);

		this.dispatchAll(await this.topicRoute.readNew(free, { BLOCK: blockMs }));
	}

	private dispatchAll(batch: readonly RedisDeliveredMessage[]): number {
		for (const msg of batch) this.slots.run(msg, this.deliver);
		return batch.length;
	}
}
