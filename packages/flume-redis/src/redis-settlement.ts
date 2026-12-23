import {
	Bytes,
	ConsumerTerms,
	DeliveryMode,
	FlumeInstance,
	Hold,
	ParkingAddress,
	ParkingLostError,
	Subscription,
	SubscriptionAddress,
	TopologyLostError,
} from "@joaofnds/flume";
import { WatchError } from "redis";
import { AcknowledgementBatch } from "./acknowledgement-batch";
import { asBuffer } from "./as-buffer";
import { ParkWaitExceededError } from "./park-wait-exceeded-error";
import { RedisConnection } from "./redis-connection";
import { HeldEntry, Settlement } from "./redis-delivered-message";
import {
	DEAD_LETTER_FIELD,
	MARK_TTL_MS,
	parkingStreamKey,
	parkMarkKey,
} from "./redis-keys";
import { RedisPosition } from "./redis-position";
import { RedisTransactions } from "./redis-transactions";
import { isPermanentReply } from "./reply-codes";

export interface RedisSettlementOptions {
	readonly sub: Subscription;
	readonly stream: string;
	readonly position: RedisPosition;
	readonly terms: ConsumerTerms;
	readonly control: RedisConnection;
	readonly transactions: RedisTransactions;
	readonly instance: FlumeInstance;
	readonly acknowledged: () => void;
	readonly lost: (cause: TopologyLostError) => void;
	readonly refused: (cause: unknown) => void;
}

/** Settles the deliveries a subscription's group holds on one stream. */
export class RedisSettlement implements Settlement {
	private readonly acknowledgements = new AcknowledgementBatch((ids) =>
		this.acknowledgeAll(ids),
	);

	constructor(private readonly options: RedisSettlementOptions) {}

	acknowledge(id: string): Promise<void> {
		return this.acknowledgements.acknowledge(id);
	}

	extend(entry: HeldEntry): Promise<Hold> {
		return this.reclaimIfHeld(entry, 0);
	}

	handBack(entry: HeldEntry, delayMs = 0): Promise<Hold> {
		const { leaseMs } = this.options.terms;
		return this.reclaimIfHeld(entry, leaseMs - Math.min(delayMs, leaseMs));
	}

	async park(
		entry: HeldEntry,
		destination: ParkingAddress,
		frame: Bytes,
	): Promise<Hold> {
		const { instance, transactions, terms } = this.options;
		const { leaseMs } = terms;
		const waitLimit = new AbortController();
		const cancelWaitLimit = instance.clock.after(leaseMs, () =>
			waitLimit.abort(new ParkWaitExceededError(leaseMs)),
		);
		const parking = new SubscriptionAddress({
			topic: destination.topic,
			namespace: destination.namespace,
			name: destination.subscription,
		});

		try {
			return await transactions.run(
				(connection) => this.parkHeld(connection, entry, { parking, frame }),
				waitLimit.signal,
			);
		} finally {
			cancelWaitLimit();
		}
	}

	private async acknowledgeAll(ids: readonly string[]): Promise<void> {
		const { control, stream, position, refused, acknowledged } = this.options;
		try {
			await control.xAck(stream, position.group, [...ids]);
		} catch (cause) {
			if (isPermanentReply(cause)) refused(cause);

			throw cause;
		}

		acknowledged();
	}

	private async hold(
		entry: HeldEntry,
		connection: RedisConnection,
	): Promise<Hold> {
		const { stream, position } = this.options;
		const [pending] = await connection.xPendingRange(
			stream,
			position.group,
			entry.id,
			entry.id,
			1,
		);
		if (pending === undefined) return "fenced";

		return pending.deliveriesCounter > entry.deliveryCount ? "fenced" : "held";
	}

	private async reclaimIfHeld(entry: HeldEntry, idleMs: number): Promise<Hold> {
		const { sub, control, stream, position } = this.options;
		if (sub.delivery === DeliveryMode.Competing) {
			const hold = await this.hold(entry, control);
			if (hold === "fenced") return hold;
		}

		await control.xClaimJustId(
			stream,
			position.group,
			position.consumer,
			0,
			entry.id,
			{ IDLE: idleMs },
		);

		return "held";
	}

	private async parkHeld(
		connection: RedisConnection,
		entry: HeldEntry,
		{
			parking,
			frame,
		}: { readonly parking: SubscriptionAddress; readonly frame: Bytes },
	): Promise<Hold> {
		const { stream, position, acknowledged } = this.options;
		const parkingStream = parkingStreamKey(parking);
		const mark = parkMarkKey(parking, { stream, id: entry.id });

		await connection.watch(mark);
		if ((await this.hold(entry, connection)) === "fenced") return "fenced";

		// A key of another type fails the XADD without aborting the XACK.
		if ((await connection.type(parkingStream)) !== "stream")
			throw this.lostParking();

		// The XADD creates a stream deleted since that check. NOMKSTREAM would
		// drop the dead letter while the XACK commits.
		const committed = await connection
			.multi()
			.xAdd(parkingStream, "*", { [DEAD_LETTER_FIELD]: asBuffer(frame) })
			.xAck(stream, position.group, entry.id)
			.set(mark, "", { PX: MARK_TTL_MS })
			.exec()
			.catch(unlessAborted);
		// Only another park of this delivery writes the mark, and it settled the delivery.
		if (committed === undefined) return "fenced";

		acknowledged();

		return "held";
	}

	private lostParking(): ParkingLostError {
		const lost = new ParkingLostError();

		this.options.lost(lost);

		return lost;
	}
}

function unlessAborted(cause: unknown): undefined {
	if (cause instanceof WatchError) return undefined;

	throw cause;
}
