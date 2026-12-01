import { GroupPosition } from "./delivery-gap-detector";
import {
	drift,
	fields,
	RedisTopologyClient,
	streamCounter,
	streamId,
} from "./redis-registration";

export async function readGroupPosition(
	client: RedisTopologyClient,
	stream: string,
	group: string,
): Promise<GroupPosition | undefined> {
	return groupPosition(
		await client.sendCommand(["XINFO", "GROUPS", stream]),
		group,
	);
}

export function groupPosition(
	reply: unknown,
	group: string,
): GroupPosition | undefined {
	if (!Array.isArray(reply)) throw drift("group list");
	const row = reply
		.map(fields)
		.find((info) => String(info.get("name")) === group);
	if (row === undefined) return undefined;

	const entriesRead = row.get("entries-read");
	return {
		lastDeliveredId: streamId(String(row.get("last-delivered-id"))),
		entriesRead: entriesRead === null ? "unknown" : streamCounter(entriesRead),
	};
}
