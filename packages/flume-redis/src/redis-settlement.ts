import {
	Bytes,
	DeliveryMode,
	ParkingLostError,
	TopologyLostError,
} from "@joaofnds/flume";
import {
	ConsumerTerms,
	FlumeInstance,
	Hold,
	Subscription,
} from "@joaofnds/flume/adapter";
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
	readonly failed: (cause: unknown) => void;
}

export class RedisSettlement implements Settlement {
	private readonly acknowledgements: AcknowledgementBatch;

	constructor(private readonly options: RedisSettlementOptions) {
		this.acknowledgements = new AcknowledgementBatch(
			(ids) => this.acknowledgeAll(ids),
			options.instance.clock,
		);
	}

	acknowledge(id: string): Promise<void> {
		return this.acknowledgements.acknowledge(id);
	}

	extend(entry: HeldEntry): Promise<Hold> {
		return this.reclaimIfHeld(entry, 0);
	}

	handBack(entry: HeldEntry, delayMs: number): Promise<Hold> {
		const leaseMs = this.options.terms.leaseMs;
		return this.reclaimIfHeld(entry, leaseMs - Math.min(delayMs, leaseMs));
	}

	async park(
		entry: HeldEntry,
		frame: Bytes,
		signal: AbortSignal,
	): Promise<Hold> {
		const { instance, transactions } = this.options;
		const leaseMs = this.options.terms.leaseMs;
		const waitLimit = new AbortController();
		const cancelWaitLimit = instance.clock.after(leaseMs, () =>
			waitLimit.abort(new ParkWaitExceededError(leaseMs)),
		);

		try {
			return await transactions.run(
				(connection) => this.parkHeld(connection, entry, frame),
				AbortSignal.any([signal, waitLimit.signal]),
			);
		} finally {
			cancelWaitLimit();
		}
	}

	private async acknowledgeAll(ids: readonly string[]): Promise<void> {
		const { control, stream, position, failed, acknowledged } = this.options;

		try {
			await control.xAck(stream, position.group, Array.from(ids));
		} catch (cause) {
			if (isPermanentReply(cause)) failed(cause);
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

		const claimed = await control.xClaimJustId(
			stream,
			position.group,
			position.consumer,
			0,
			entry.id,
			{ IDLE: idleMs },
		);

		return claimed.length === 0 ? "fenced" : "held";
	}

	private async parkHeld(
		connection: RedisConnection,
		entry: HeldEntry,
		frame: Bytes,
	): Promise<Hold> {
		const { sub, stream, position, acknowledged } = this.options;
		const parkingStream = parkingStreamKey(sub);
		const mark = parkMarkKey(sub, { stream, id: entry.id });

		const [, hold, parkingType] = await Promise.all([
			connection.watch(mark),
			this.hold(entry, connection),
			connection.type(parkingStream),
		]);
		if (hold === "fenced") return hold;

		// Without it, an XADD that fails on a key of another type would still let
		// the XACK drop the message.
		if (parkingType !== "stream") {
			const lost = new ParkingLostError();

			this.options.lost(lost);

			throw lost;
		}

		// NOMKSTREAM would drop the dead letter of a stream deleted since that
		// check while the XACK commits.
		const committed = await connection
			.multi()
			.xAdd(parkingStream, "*", { [DEAD_LETTER_FIELD]: asBuffer(frame) })
			.xAck(stream, position.group, entry.id)
			.set(mark, "", { PX: MARK_TTL_MS })
			.exec()
			.catch(unlessParkedMeanwhile);
		if (committed === undefined) return "fenced";

		acknowledged();

		return "held";
	}
}

function unlessParkedMeanwhile(cause: unknown): undefined {
	if (cause instanceof WatchError) return undefined;

	throw cause;
}
