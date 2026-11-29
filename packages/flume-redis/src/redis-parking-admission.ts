import {
	type Bytes,
	type DeliveryExecution,
	type ManifestSubscription,
} from "@joaofnds/flume";
import type { RedisCommandLane } from "./redis-command-lane";
import { RedisCommandRefused } from "./redis-command-refused";
import {
	parkingFenceKey,
	parkingRecordKey,
	parkingStartSlot,
	parkingStripeKey,
} from "./redis-parking-keys";
import {
	execNative,
	expired,
	type NativeCommand,
	owned,
	type ParkingRow,
	type ParkingSource,
	parkingSlots,
	pendingOwnerCommand,
	readParkingSlot,
	redisNow,
	remainingSourceLease,
	watchedTransaction,
} from "./redis-parking-native";
import { parkingSourceHash } from "./redis-parking-original";
import { RedisParkingRowError } from "./redis-parking-row-error";

type Admission =
	| {
			outcome: "invoke" | "settle" | "resume-parking";
			slot: number;
			expires: number;
	  }
	| { outcome: "held" };
export async function admitParkingSource(options: {
	lane: RedisCommandLane;
	state: string;
	revision: string;
	source: ParkingSource;
	token: string;
	execution: DeliveryExecution;
	policy: ManifestSubscription["parkingRetry"];
	leaseMs: number;
	deadline: number;
	frame?: Bytes;
	observeCapacity(full: boolean): void;
}): Promise<Admission> {
	const {
		lane,
		state,
		revision,
		source,
		token,
		execution,
		policy,
		leaseMs,
		deadline,
		frame,
		observeCapacity,
	} = options;
	const op = `${source.route}:${source.id}`,
		limit = policy.maxPending,
		directory = { state, revision, limit };
	const stripe = parkingStripeKey(directory, op);
	let slot = parkingStartSlot({
		consumer: source.consumer,
		operation: op,
		limit,
	});
	const skipped = new Set<number>();
	for (let searched = 0; searched <= limit; searched++) {
		const recordKey = parkingRecordKey(state, slot),
			fence = parkingFenceKey(state, slot);
		const result = await watchedTransaction(
			lane,
			deadline,
			[recordKey, fence, stripe],
			(c) => {
				const start = execution.now();
				return Promise.all([
					parkingSlots(c, directory),
					readParkingSlot(c, directory, slot).catch((e) => {
						if (e instanceof RedisParkingRowError) return e;
						throw e;
					}),
					c.sendCommand(["TIME"]),
					owned(c, source, leaseMs),
					c.get(stripe),
					start,
				]);
			},
			async (
				c,
				[slots, saved, time, remaining, stripeValue, start],
			): Promise<Admission | { next: number }> => {
				execution.assertCanInvoke();
				if (!stripeValue)
					throw new RedisCommandRefused("Missing registered parking stripe");
				const existing = slots.indexOf(op),
					free = slots.some((v) => v === null);
				observeCapacity(!free);
				if (existing >= 0 && slots.lastIndexOf(op) !== existing)
					throw new RedisCommandRefused("Duplicated parking slot ownership");
				if (existing >= 0 && existing !== slot) return { next: existing };
				if (
					saved instanceof RedisParkingRowError ||
					(saved?.op ?? null) !== slots[slot]
				) {
					if (existing === slot) throw new RedisParkingRowError(slot);
				} else if (existing === slot || !saved) {
					const at = redisNow(time);
					const record = existing === slot ? saved?.record : undefined;
					if (
						record &&
						!record.invokable &&
						!record.row.position &&
						(expired(record.row, at) || record.row.next > at)
					)
						return { outcome: "held" };
					const hash = parkingSourceHash(source);
					if (record && record.row.sourceHash !== hash)
						throw new RedisParkingRowError(slot);
					const commands: NativeCommand[] = [];
					if (record) {
						if (record.invokable && record.row.originalCount !== source.count) {
							const refreshed = {
								...record.row,
								originalCount: source.count,
								template: frame === undefined,
							};
							commands.push([
								"HSET",
								recordKey,
								"m",
								JSON.stringify(refreshed),
								...(frame ? ["b", Buffer.from(frame)] : []),
							]);
						}
					} else {
						const row: ParkingRow = {
							slot,
							sourceHash: hash,
							originalCount: source.count,
							attempts: 0,
							totalAttempts: 0,
							episode: 1,
							limit: policy.maxAttempts,
							last: at,
							next: at,
							template: frame === undefined,
						};
						commands.push(
							[
								"HSET",
								recordKey,
								"op",
								op,
								"m",
								JSON.stringify(row),
								"v",
								"before-handler",
								...(frame ? ["b", Buffer.from(frame)] : []),
							],
							["HSET", state, `s:${slot}`, op],
							["SET", stripe, token],
						);
					}
					commands.push(
						["SET", fence, token, "PXAT", String(at + remaining)],
						pendingOwnerCommand(source),
					);
					execution.assertCanInvoke();
					const beforeExec = execution.now();
					const replies = await execNative(c, commands);
					const finalRemaining = remainingSourceLease(
						replies.at(-1),
						source,
						leaseMs,
					);
					if (!record)
						observeCapacity(slots.filter((v) => v === null).length === 1);
					return {
						slot,
						expires: Math.min(start + remaining, beforeExec + finalRemaining),
						outcome:
							!record || record.invokable
								? "invoke"
								: record.row.position
									? "settle"
									: "resume-parking",
					};
				}
				skipped.add(slot);
				for (let offset = 1; offset < limit; offset++) {
					const next = (slot + offset) % limit;
					if (slots[next] === null && !skipped.has(next)) return { next };
				}
				return { outcome: "held" };
			},
		);
		if (!("next" in result)) return result;
		slot = result.next;
	}
	throw new RedisCommandRefused("Parking slot selection did not converge");
}
