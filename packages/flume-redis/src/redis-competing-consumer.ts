import {
	ConsumerFailureReason,
	ConsumerLifetime,
	DeliveredMessage,
	FlumeInstance,
	Hold,
	PreparedConsumer,
	reconnectDelayMs,
	Subscription,
	SubscriptionLease,
	TopologyLostError,
} from "@joaofnds/flume";
import { AcknowledgementBatch } from "./acknowledgement-batch";
import {
	isErrorCode,
	isPermanentReply,
	READ_BLOCK_MS,
	RedisConnection,
	RedisReadingConnection,
} from "./redis-connection";
import { HeldEntry, RedisDeliveredMessage } from "./redis-delivered-message";
import { groupName, topicStreamKey } from "./redis-keys";

export const COMPETING_CONSUMER = "competing";

export class RedisCompetingConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly stream: string;
	private readonly group: string;
	private readonly inFlight = new Set<Promise<void>>();
	private readonly stopped = Promise.withResolvers<void>();
	private reading?: Promise<void>;
	private readerId?: number;
	private stopping = false;
	private readonly acknowledgements = new AcknowledgementBatch(async (ids) => {
		await this.control.xAck(this.stream, this.group, [...ids]);
	});

	constructor(
		private readonly sub: Subscription,
		private readonly lease: SubscriptionLease,
		private readonly deliver: (msg: DeliveredMessage) => Promise<void>,
		private readonly reader: RedisReadingConnection,
		private readonly control: RedisConnection,
		private readonly instance: FlumeInstance,
	) {
		this.stream = topicStreamKey(sub.topic);
		this.group = groupName(sub);
	}

	async activate(): Promise<void> {
		this.reader.on("ready", () => {
			this.readerId = undefined;
		});
		await this.reader.connect();

		this.owner.resume();
		this.reading = this.read();
	}

	async stop(): Promise<void> {
		this.stopping = true;
		this.stopped.resolve();
		// Destroying the socket alone leaves the read waiting on the server
		// until it sees the close, and an entry added meanwhile is handed to
		// this departed reader and waits out the lease.
		await this.unblockReader();
		if (this.reader.isOpen) this.reader.destroy();

		await this.reading;
		await Promise.all(this.inFlight);
		this.owner.stop();
	}

	private async read(): Promise<void> {
		let failedReads = 0;
		while (!this.stopping) {
			const free = this.sub.slots - this.inFlight.size;
			if (free === 0) {
				await Promise.race(this.inFlight);
				continue;
			}

			try {
				const claimed = await this.claim(free);
				for (const msg of claimed) this.dispatch(msg);
				const batch =
					claimed.length < free
						? await this.readBatch(free - claimed.length)
						: [];
				failedReads = 0;
				this.owner.resume();
				for (const msg of batch) this.dispatch(msg);
			} catch (cause) {
				if (isErrorCode(cause, "NOGROUP")) {
					this.end("lost", new TopologyLostError(cause));
				} else if (isPermanentReply(cause)) {
					this.end("failed", cause);
				} else if (this.reader.isReady) {
					this.owner.stall();
					await this.pause(
						reconnectDelayMs(this.instance.random, failedReads++),
					);
				} else {
					this.owner.stall();
					await this.reconnected();
				}
			}
		}
	}

	private async unblockReader(): Promise<void> {
		if (this.readerId === undefined || !this.control.isReady) return;

		await this.control.clientUnblock(this.readerId).catch(() => {});
	}

	private async pause(delayMs: number): Promise<void> {
		const woken = Promise.withResolvers<void>();
		const cancel = this.instance.clock.after(delayMs, woken.resolve);
		this.reader.once("ready", woken.resolve);
		try {
			await Promise.race([woken.promise, this.stopped.promise]);
		} finally {
			cancel();
			this.reader.off("ready", woken.resolve);
		}
	}

	private async reconnected(): Promise<void> {
		const ready = Promise.withResolvers<void>();
		this.reader.once("ready", ready.resolve);
		try {
			await Promise.race([ready.promise, this.stopped.promise]);
		} finally {
			this.reader.off("ready", ready.resolve);
		}
	}

	private end(reason: ConsumerFailureReason, cause: unknown): void {
		if (this.stopping) return;

		this.stopping = true;
		if (this.reader.isOpen) this.reader.destroy();
		this.owner.fail(reason, cause);
	}

	private async claim(free: number): Promise<RedisDeliveredMessage[]> {
		const listed = await this.reader.xPendingRange(
			this.stream,
			this.group,
			"-",
			"+",
			free,
			{ IDLE: this.lease.leaseMs },
		);
		if (listed.length === 0) return [];

		const claimed = await this.reader.xClaim(
			this.stream,
			this.group,
			COMPETING_CONSUMER,
			this.lease.leaseMs,
			listed.map(({ id }) => id.toString()),
		);
		const claimedFields = new Map(
			claimed.flatMap((entry) =>
				entry === null ? [] : [[entry.id.toString(), entry.message]],
			),
		);
		return listed.flatMap(({ id, deliveriesCounter }) => {
			const fields = claimedFields.get(id.toString());
			if (fields === undefined) return [];

			return [this.message(id.toString(), fields, deliveriesCounter + 1)];
		});
	}

	private async readBatch(free: number): Promise<RedisDeliveredMessage[]> {
		this.readerId ??= await this.reader.clientId();
		const reply = await this.reader.xReadGroup(
			this.group,
			COMPETING_CONSUMER,
			{ key: this.stream, id: ">" },
			{ COUNT: free, BLOCK: READ_BLOCK_MS },
		);

		return (reply ?? []).flatMap(({ messages }) =>
			messages.map(({ id, message }) =>
				this.message(id.toString(), message, 1),
			),
		);
	}

	private message(
		id: string,
		fields: Record<string, unknown>,
		deliveryCount: number,
	): RedisDeliveredMessage {
		return RedisDeliveredMessage.read({
			topic: this.sub.topic,
			id,
			fields,
			deliveryCount,
			settlement: this.settlement,
		});
	}

	private dispatch(msg: RedisDeliveredMessage): void {
		const delivery = this.deliver(msg)
			.catch(() => {})
			.finally(() => this.inFlight.delete(delivery));
		this.inFlight.add(delivery);
	}

	private async hold(entry: HeldEntry): Promise<Hold> {
		const [pending] = await this.control.xPendingRange(
			this.stream,
			this.group,
			entry.id,
			entry.id,
			1,
		);
		if (pending === undefined) return "fenced";

		return pending.deliveriesCounter > entry.deliveryCount ? "fenced" : "held";
	}

	private readonly settlement = {
		acknowledge: (id: string) => this.acknowledgements.acknowledge(id),
		extend: async (entry: HeldEntry): Promise<Hold> => {
			const hold = await this.hold(entry);
			if (hold === "fenced") return hold;

			await this.control.xClaimJustId(
				this.stream,
				this.group,
				COMPETING_CONSUMER,
				0,
				entry.id,
			);
			return hold;
		},
		handBack: async (entry: HeldEntry, delayMs = 0): Promise<Hold> => {
			const hold = await this.hold(entry);
			if (hold === "fenced") return hold;

			const { leaseMs } = this.lease;
			await this.control.xClaimJustId(
				this.stream,
				this.group,
				COMPETING_CONSUMER,
				0,
				entry.id,
				{ IDLE: leaseMs - Math.min(delayMs, leaseMs) },
			);
			return hold;
		},
	};
}
