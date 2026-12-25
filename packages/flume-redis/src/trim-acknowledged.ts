import { RedisConnection } from "./redis-connection";
import { isErrorCode } from "./reply-codes";
import { groupsOf, requireDeleted, StreamGroups } from "./stream-groups";
import { StreamId } from "./stream-id";
import { TRIM_OPTIONS } from "./sweep-chunk";

export type RemovedWithoutGroups = "everything" | "nothing";

export async function trimAcknowledged(
	control: RedisConnection,
	stream: string,
	withoutGroups: RemovedWithoutGroups,
	signal: AbortSignal,
): Promise<void> {
	const bound = await maybeAcknowledgedBound(control, stream, withoutGroups);
	if (bound === undefined) return;

	const id = bound.toString();

	let removed: number;

	do {
		removed = await control.xTrim(
			stream,
			"MINID",
			id,
			TRIM_OPTIONS.approximately,
		);
	} while (removed > 0 && !signal.aborted);

	if (removed > 0) return;

	await control.xTrim(stream, "MINID", id, TRIM_OPTIONS.exactly);
}

async function maybeAcknowledgedBound(
	control: RedisConnection,
	stream: string,
	withoutGroups: RemovedWithoutGroups,
): Promise<StreamId | undefined> {
	// Read after the groups, it could pass one created in between, and the trim
	// would take that group's entries.
	const last = await maybeLastGeneratedId(control, stream);
	const groups = await groupsOf(control, stream);
	if (groups.length === 0) {
		if (withoutGroups === "nothing") return undefined;

		return last === undefined ? undefined : last.next();
	}

	let least: StreamId | undefined;

	for (const group of groups) {
		const bound = await maybeGroupBound(control, stream, group);
		if (bound === undefined) continue;

		if (least === undefined || bound.isBefore(least)) least = bound;
	}

	return least;
}

async function maybeGroupBound(
	control: RedisConnection,
	stream: string,
	group: StreamGroups[number],
): Promise<StreamId | undefined> {
	const delivered = StreamId.parse(String(group["last-delivered-id"]));

	if (group.pending === 0) return delivered.next();

	try {
		const pending = await control.xPending(stream, String(group.name));
		return pending.firstId === null
			? delivered.next()
			: StreamId.parse(String(pending.firstId));
	} catch (cause) {
		if (isErrorCode(cause, "NOGROUP")) return undefined;

		throw cause;
	}
}

async function maybeLastGeneratedId(
	control: RedisConnection,
	stream: string,
): Promise<StreamId | undefined> {
	try {
		const info = await control.xInfoStream(stream);
		return StreamId.parse(String(info["last-generated-id"]));
	} catch (cause) {
		await requireDeleted(control, stream, cause);
		return undefined;
	}
}
