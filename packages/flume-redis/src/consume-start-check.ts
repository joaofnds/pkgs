import { BrokerProbe } from "./broker-probe";
import { GroupPosition } from "./delivery-gap-detector";
import { groupPosition } from "./redis-group-position";
import {
	drift,
	fields,
	missing,
	RedisTopologyClient,
	streamCounter,
	streamId,
} from "./redis-registration";
import {
	SCAN_LIMIT,
	ScannedWindow,
	StreamSnapshot,
	scannedWindow,
	unreadWindow,
} from "./unread-window";

export interface StartCheckClient extends RedisTopologyClient {
	snapshot(commands: readonly string[][]): Promise<unknown>;
}

export interface StartCheckRoute {
	readonly stream: string;
	readonly group: string;
}

export async function reportUnreadRemoved(
	client: StartCheckClient,
	probe: BrokerProbe<unknown>,
	{ stream, group }: StartCheckRoute,
): Promise<GroupPosition> {
	const reply = await client.snapshot([
		["XINFO", "STREAM", stream],
		["XINFO", "GROUPS", stream],
	]);
	if (!Array.isArray(reply) || reply.length !== 2)
		throw drift("stream snapshot");
	const snapshot = streamSnapshot(reply[0]);
	const position = groupPosition(reply[1], group);
	if (position === undefined) throw missing("consumer group");

	const window = await settle(client, stream, snapshot, position);
	if (window.kind === "none") return position;

	probe.deliveryGap?.({ stream, group, ...window.gap });
	return window.resume;
}

export const CLAIM_PAGE = 100;
export const CLAIM_PAGES = 10;
const UNREACHABLE_IDLE_MS = "9223372036854775807";

export async function reportPendingRemoved(
	client: RedisTopologyClient,
	probe: BrokerProbe<unknown>,
	consumer: string,
	{ stream, group }: StartCheckRoute,
): Promise<void> {
	let cursor = "0-0";
	for (let page = 0; page < CLAIM_PAGES; page++) {
		const reply = await client.sendCommand([
			"XAUTOCLAIM",
			stream,
			group,
			consumer,
			UNREACHABLE_IDLE_MS,
			cursor,
			"COUNT",
			String(CLAIM_PAGE),
			"JUSTID",
		]);
		if (!Array.isArray(reply) || !Array.isArray(reply[2]))
			throw drift("pending scan");
		for (const id of reply[2])
			probe.deliveryIssue?.({
				stream,
				group,
				id: streamId(String(id)),
				reason: "trimmed-pending",
			});
		cursor = streamId(String(reply[0]));
		if (cursor === "0-0") return;
	}
}

async function settle(
	client: RedisTopologyClient,
	stream: string,
	snapshot: StreamSnapshot,
	position: GroupPosition,
): Promise<ScannedWindow> {
	const window = unreadWindow(snapshot, position);
	if (window.kind !== "scan") return window;

	const present = await client.sendCommand([
		"XRANGE",
		stream,
		`(${window.after}`,
		window.through,
		"COUNT",
		String(SCAN_LIMIT + 1),
	]);
	if (!Array.isArray(present)) throw drift("stream scan");
	return scannedWindow(
		snapshot,
		position,
		present.map((entry) =>
			streamId(String(Array.isArray(entry) ? entry[0] : undefined)),
		),
	);
}

function streamSnapshot(reply: unknown): StreamSnapshot {
	const info = fields(reply);
	const first = info.get("first-entry");
	if (first !== null && !Array.isArray(first)) throw drift("first entry");
	return {
		length: streamCounter(info.get("length")),
		entriesAdded: streamCounter(info.get("entries-added")),
		firstEntryId: first === null ? undefined : streamId(String(first[0])),
		lastGeneratedId: streamId(String(info.get("last-generated-id"))),
		maxDeletedEntryId: streamId(String(info.get("max-deleted-entry-id"))),
	};
}
