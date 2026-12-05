import {
	Bytes,
	DeliveryRoute,
	extensionIntervalMs,
	FlumeInstance,
	Hold,
	ParkingAddress,
	Subscription,
	SubscriptionAddress,
	SubscriptionLease,
	TopologyLostError,
} from "@joaofnds/flume";
import { WatchError } from "redis";
import { AcknowledgementBatch } from "./acknowledgement-batch";
import { LeaseKeeper } from "./lease-keeper";
import { ParkAbortedError } from "./park-aborted-error";
import { ParkWaitExceededError } from "./park-wait-exceeded-error";
import { RedisConnection, RedisReadingConnection } from "./redis-connection";
import { HeldEntry, RedisDeliveredMessage } from "./redis-delivered-message";
import {
	DEAD_LETTER_FIELD,
	groupName,
	parkingStreamKey,
	redriveStreamKey,
	topicStreamKey,
} from "./redis-keys";
import { RedisTransactions } from "./redis-transactions";

export const COMPETING_CONSUMER = "competing";
const PARK_ATTEMPTS = 10;

/** What every route of one competing subscription reads and settles with. */
export interface RouteContext {
	readonly sub: Subscription;
	readonly lease: SubscriptionLease;
	readonly reader: RedisReadingConnection;
	readonly control: RedisConnection;
	readonly transactions: RedisTransactions;
	readonly instance: FlumeInstance;
	readonly lost: (cause: TopologyLostError) => void;
}

/**
 * One stream a competing subscription reads through its group, the topic
 * stream or its redrive stream, with the deliveries held on it settled there.
 */
export class RedisRoute {
	private readonly stream: string;
	private readonly group: string;
	private readonly acknowledgements = new AcknowledgementBatch(async (ids) => {
		await this.context.control.xAck(this.stream, this.group, [...ids]);
	});

	constructor(
		private readonly route: DeliveryRoute,
		private readonly context: RouteContext,
	) {
		this.stream =
			route === "topic"
				? topicStreamKey(context.sub.topic)
				: redriveStreamKey(context.sub);
		this.group = groupName(context.sub);
	}

	async claim(free: number): Promise<RedisDeliveredMessage[]> {
		const { reader, lease } = this.context;
		const listed = await reader.xPendingRange(
			this.stream,
			this.group,
			"-",
			"+",
			free,
			{ IDLE: lease.leaseMs },
		);
		if (listed.length === 0) return [];

		const claimed = await reader.xClaim(
			this.stream,
			this.group,
			COMPETING_CONSUMER,
			lease.leaseMs,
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
			COMPETING_CONSUMER,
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
		const hold = await this.hold(entry, this.context.control);
		if (hold === "fenced") return hold;

		await this.context.control.xClaimJustId(
			this.stream,
			this.group,
			COMPETING_CONSUMER,
			0,
			entry.id,
			{ IDLE: idleMs },
		);
		return hold;
	}

	private async park(
		entry: HeldEntry,
		destination: ParkingAddress,
		frame: Bytes,
	): Promise<Hold> {
		const { instance, transactions } = this.context;
		const { leaseMs } = this.context.lease;
		const waitLimit = new AbortController();
		const cancelWaitLimit = instance.clock.after(leaseMs, () =>
			waitLimit.abort(new ParkWaitExceededError(leaseMs)),
		);
		const keeper = new LeaseKeeper(
			instance.clock,
			extensionIntervalMs(leaseMs),
			() => this.reclaimIfHeld(entry, 0),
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
			keeper.stop();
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
				const lost = new TopologyLostError();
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
			const { leaseMs } = this.context.lease;
			return this.reclaimIfHeld(entry, leaseMs - Math.min(delayMs, leaseMs));
		},
		park: (
			entry: HeldEntry,
			destination: ParkingAddress,
			frame: Bytes,
		): Promise<Hold> => this.park(entry, destination, frame),
	};
}
