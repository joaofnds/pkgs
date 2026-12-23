import {
	LedgerDestination,
	PendingDelivery,
} from "@joaofnds/flume-test-support";
import { groupOf } from "./group-of";
import { RedisRead } from "./redis-reads";

export function deliveryCountIn(
	read: RedisRead,
): (delivery: PendingDelivery) => Promise<number> {
	return ({ destination, messageId }) =>
		read(async (client) => {
			const { stream, group } = groupOf(destination);
			const [pending] = await client.xPendingRange(
				stream,
				group,
				messageId,
				messageId,
				1,
			);

			return pending?.deliveriesCounter ?? 0;
		});
}

/** Reads the id of each entry up to the destination's group's last-delivered id that the group no longer holds pending. That includes entries stored before the group was created, since the server keeps no record of which entries a group was delivered. */
export function settledIn(
	read: RedisRead,
): (destination: LedgerDestination) => Promise<readonly string[]> {
	return (destination) =>
		read(async (client) => {
			const { stream, group } = groupOf(destination);
			const groups = await client.xInfoGroups(stream);
			const found = groups.find(({ name }) => String(name) === group);
			if (found === undefined)
				throw new Error(`the server holds no group ${group} on ${stream}`);

			const delivered =
				(await client.xRange(
					stream,
					"-",
					String(found["last-delivered-id"]),
				)) ?? [];
			if (delivered.length === 0) return [];

			const pending = await client.xPendingRange(
				stream,
				group,
				"-",
				"+",
				delivered.length,
			);
			const pendingIds = new Set(pending.map(({ id }) => id));

			return delivered.map(({ id }) => id).filter((id) => !pendingIds.has(id));
		});
}
