import { randomUUID } from "node:crypto";
import { WatchError } from "redis";
import type { ReadClient } from "./clients";
import {
	parkingFenceKey,
	parkingRecordKey,
	parkingRecoveryKey,
	parkingStripeKey,
} from "./redis-parking-keys";
import { parkingSlots, redisNow } from "./redis-parking-native";
import { drift } from "./redis-registration";

interface ParkingSourceClaim {
	stream: string;
	group: string;
	id: string;
	consumer: string;
	minIdleTime: number;
	recoverThrough?: number;
	key: string;
	revision: string;
	limit: number;
	operation: string;
}

export async function claimParkingSource(
	reader: ReadClient,
	source: ParkingSourceClaim,
	check: () => void,
): Promise<[Buffer, Buffer[]][] | undefined> {
	const {
		stream,
		group,
		id,
		consumer,
		minIdleTime,
		key,
		revision,
		limit,
		operation,
	} = source;
	const readPending = () => reader.xPendingRange(stream, group, id, id, 1);
	const directory = { state: key, revision, limit };
	const stripe = parkingStripeKey(directory, operation);
	try {
		const [[clock, pending], , slots, stripeValue] = await Promise.all([
			// TIME inside the transaction reads the instant XPENDING measures idle at,
			// which dates the delivery exactly. Its EXEC drops every WATCH, so it runs first.
			reader.multi().time().xPendingRange(stream, group, id, id, 1).execTyped(),
			reader.watch([key, stripe]),
			parkingSlots(reader, directory),
			reader.get(stripe),
		]);
		if (!stripeValue) throw drift("registered parking stripe");
		const observed = pending[0];
		if (!observed) return [];
		const now = redisNow(clock);
		const deliveredAt = now - observed.millisecondsSinceLastDelivery;
		const early = observed.millisecondsSinceLastDelivery < minIdleTime;
		const through = source.recoverThrough;
		if (through !== undefined && now <= through) return;
		if (
			early &&
			(through === undefined ||
				String(observed.consumer) !== consumer ||
				deliveredAt > through)
		)
			return [];

		const token = randomUUID();
		const slot = slots.indexOf(operation);
		const fence = slot < 0 ? undefined : parkingFenceKey(key, slot);
		const guard = parkingRecoveryKey(key);
		if (fence) {
			const record = parkingRecordKey(key, slot);
			await reader.watch([record, fence]);
			if (String(await reader.hGet(record, "op")) !== operation) {
				await reader.multi().exec();
				return [];
			}
		}
		if (early) {
			// A recent uncharged source has no slot fence. Expiry aborts this
			// WATCH before another reader can claim the source at its native idle time.
			check();
			await reader.set(guard, token, { PXAT: deliveredAt + minIdleTime - 1 });
			const [, armed, current] = await Promise.all([
				reader.watch(guard),
				reader.get(guard),
				readPending(),
			]);
			if (String(armed) !== token) return;
			if (
				String(current[0]?.consumer) !== consumer ||
				current[0]?.deliveriesCounter !== observed.deliveriesCounter
			)
				return [];
		}

		check();
		const claim = reader
			.multi()
			.addCommand([
				"XCLAIM",
				stream,
				group,
				consumer,
				early ? "0" : String(minIdleTime),
				id,
			])
			.set(stripe, token);
		if (fence) claim.del(fence);
		if (early) claim.del(guard);
		const [rows] = await claim.exec();
		if (!Array.isArray(rows)) throw drift("parking source claim");
		if (!rows.length) return [];
		if (
			rows.length !== 1 ||
			!Array.isArray(rows[0]) ||
			String(rows[0][0]) !== id
		)
			throw drift("parking source position");

		// node-redis decodes EXEC replies as strings, including binary field names.
		check();
		return reader.sendCommand(["XRANGE", stream, id, id]);
	} catch (error) {
		if (error instanceof WatchError) return;
		throw error;
	} finally {
		if (reader.isWatching) await reader.unwatch();
	}
}
