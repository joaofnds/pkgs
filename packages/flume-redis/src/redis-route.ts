import {
	Bytes,
	ConsumerTerms,
	DeliveryMode,
	DeliveryRoute,
	FlumeInstance,
	Hold,
	ParkingAddress,
	ParkingLostError,
	Subscription,
	SubscriptionAddress,
	TopologyLostError,
} from "@joaofnds/flume";
import { WatchError } from "redis";
import { AcknowledgedTrim } from "./acknowledged-trim";
import { AcknowledgementBatch } from "./acknowledgement-batch";
import { ParkAbortedError } from "./park-aborted-error";
import { ParkWaitExceededError } from "./park-wait-exceeded-error";
import { RedisConnection, RedisReadingConnection } from "./redis-connection";
import { HeldEntry, RedisDeliveredMessage } from "./redis-delivered-message";
import {
	DEAD_LETTER_FIELD,
	parkingStreamKey,
	redriveStreamKey,
	topicStreamKey,
} from "./redis-keys";
import { RedisPosition } from "./redis-position";
import { RedisTransactions } from "./redis-transactions";

const PARK_ATTEMPTS = 10;

/** What every route of one subscription reads and settles with. */
export interface RouteContext {
	readonly sub: Subscription;
	readonly position: RedisPosition;
	readonly terms: ConsumerTerms;
	readonly reader: RedisReadingConnection;
	readonly control: RedisConnection;
	readonly transactions: RedisTransactions;
	readonly instance: FlumeInstance;
	readonly lost: (cause: TopologyLostError) => void;
	readonly sweepFailed: (cause: unknown) => void;
}

/**
 * One stream a subscription reads through its group, the topic stream or a
 * competing subscription's redrive stream, with the deliveries held on it
 * settled there.
 */
export class RedisRoute {
	private readonly stream: string;
	private readonly group: string;
	private readonly consumer: string;
	private readonly trim?: AcknowledgedTrim;
	private readonly acknowledgements = new AcknowledgementBatch(async (ids) => {
		await this.context.control.xAck(this.stream, this.group, [...ids]);
		this.trim?.acknowledged();
	});

	constructor(
		private readonly route: DeliveryRoute,
		private readonly context: RouteContext,
	) {
		this.stream =
			route === "topic"
				? topicStreamKey(context.sub.topic)
				: redriveStreamKey(context.sub);
		this.group = context.position.group;
		this.consumer = context.position.consumer;
		if (route === "redrive" || context.terms.removesAcknowledged)
			this.trim = new AcknowledgedTrim({
				control: context.control,
				topic: context.sub.topic,
				stream: this.stream,
				withoutGroups: route === "topic" ? "everything" : "nothing",
				instance: context.instance,
				failed: context.sweepFailed,
			});
	}

	stop(): Promise<void> {
		return this.trim?.stop() ?? Promise.resolve();
	}

	async deletePosition(): Promise<void> {
		const { control } = this.context;
		try {
			await control.xGroupDestroy(this.stream, this.group);
		} catch (cause) {
			if ((await control.exists(this.stream)) === 1) throw cause;
		}
	}

	async claim(free: number): Promise<RedisDeliveredMessage[]> {
		const { reader, terms } = this.context;
		const listed = await reader.xPendingRange(
			this.stream,
			this.group,
			"-",
			"+",
			free,
			{ IDLE: terms.leaseMs },
		);
		if (listed.length === 0) return [];

		const claimed = await reader.xClaim(
			this.stream,
			this.group,
			this.consumer,
			terms.leaseMs,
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

	async readNew(
		free: number,
		wait: { readonly BLOCK?: number },
	): Promise<RedisDeliveredMessage[]> {
		const reply = await this.context.reader.xReadGroup(
			this.group,
			this.consumer,
			{ key: this.stream, id: ">" },
			{ COUNT: free, ...wait },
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
			topic: this.context.sub.topic,
			route: this.route,
			id,
			fields,
			deliveryCount,
			settlement: this.settlement,
			instanceId:
				this.context.sub.delivery === DeliveryMode.Broadcast
					? this.context.instance.id
					: undefined,
		});
	}

	private async hold(
		entry: HeldEntry,
		connection: RedisConnection,
	): Promise<Hold> {
		const [pending] = await connection.xPendingRange(
			this.stream,
			this.group,
			entry.id,
			entry.id,
			1,
		);
		if (pending === undefined) return "fenced";

		return pending.deliveriesCounter > entry.deliveryCount ? "fenced" : "held";
	}

	private async reclaimIfHeld(entry: HeldEntry, idleMs: number): Promise<Hold> {
		if (this.context.sub.delivery === DeliveryMode.Competing) {
			const hold = await this.hold(entry, this.context.control);
			if (hold === "fenced") return hold;
		}

		await this.context.control.xClaimJustId(
			this.stream,
			this.group,
			this.consumer,
			0,
			entry.id,
			{ IDLE: idleMs },
		);
		return "held";
	}

	private async park(
		entry: HeldEntry,
		destination: ParkingAddress,
		frame: Bytes,
	): Promise<Hold> {
		const { instance, transactions } = this.context;
		const { leaseMs } = this.context.terms;
		const waitLimit = new AbortController();
		const cancelWaitLimit = instance.clock.after(leaseMs, () =>
			waitLimit.abort(new ParkWaitExceededError(leaseMs)),
		);
		const parking = parkingStreamKey(
			new SubscriptionAddress({
				topic: destination.topic,
				namespace: destination.namespace,
				name: destination.subscription,
			}),
		);

		try {
			return await transactions.run(
				(connection) => this.parkAttempts(connection, entry, parking, frame),
				waitLimit.signal,
			);
		} finally {
			cancelWaitLimit();
		}
	}

	private async parkAttempts(
		connection: RedisConnection,
		entry: HeldEntry,
		parking: string,
		frame: Bytes,
	): Promise<Hold> {
		for (let attempt = 1; attempt <= PARK_ATTEMPTS; attempt++) {
			await connection.watch(parking);
			if ((await this.hold(entry, connection)) === "fenced") return "fenced";

			// A park without its stream would acknowledge the delivery while its
			// dead letter is dropped: NOMKSTREAM skips a missing key, and a key of
			// another type fails the XADD without aborting the XACK.
			if ((await connection.type(parking)) !== "stream") {
				const lost = new ParkingLostError();
				this.context.lost(lost);
				throw lost;
			}

			try {
				await connection
					.multi()
					.xAddNoMkStream(parking, "*", {
						[DEAD_LETTER_FIELD]: Buffer.from(
							frame.buffer,
							frame.byteOffset,
							frame.byteLength,
						),
					})
					.xAck(this.stream, this.group, entry.id)
					.exec();
				this.trim?.acknowledged();
				return "held";
			} catch (cause) {
				if (!(cause instanceof WatchError)) throw cause;
			}
		}

		throw new ParkAbortedError(PARK_ATTEMPTS);
	}

	private readonly settlement = {
		acknowledge: (id: string) => this.acknowledgements.acknowledge(id),
		extend: (entry: HeldEntry): Promise<Hold> => this.reclaimIfHeld(entry, 0),
		handBack: (entry: HeldEntry, delayMs = 0): Promise<Hold> => {
			const { leaseMs } = this.context.terms;
			return this.reclaimIfHeld(entry, leaseMs - Math.min(delayMs, leaseMs));
		},
		park: (
			entry: HeldEntry,
			destination: ParkingAddress,
			frame: Bytes,
		): Promise<Hold> => this.park(entry, destination, frame),
	};
}
