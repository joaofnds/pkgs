import { RedisConnection } from "./redis-connection";
import { isErrorCode } from "./reply-codes";
import { groupsOf, StreamGroups, streamDeleted } from "./stream-groups";
import { StreamId } from "./stream-id";

const TRIM_STEP = 10_000;

/**
 * Removes the prefix of `stream` every group of it has acknowledged. A stream
 * no group reads loses everything or nothing, as `withoutGroups` says. The
 * last id is read before the groups, so a group created between the two reads
 * starts at or after that id and loses nothing to the trim. A group destroyed
 * between the read of the groups and the read of its pending entries bounds
 * nothing, and when every group is destroyed so, nothing is trimmed. Once a
 * signal aborts it starts no further step, and a later run removes the rest.
 */
export async function trimAcknowledged(
	control: RedisConnection,
	stream: string,
	withoutGroups: "everything" | "nothing",
	signal?: AbortSignal,
): Promise<void> {
	const bound = await acknowledgedBound(control, stream, withoutGroups);
	if (bound === undefined) return;

	const id = bound.toString();

	while (!signal?.aborted) {
		const removed = await control.xTrim(stream, "MINID", id, {
			strategyModifier: "~",
			LIMIT: TRIM_STEP,
		});
		if (removed > 0) continue;

		await control.xTrim(stream, "MINID", id);

		return;
	}
}

async function acknowledgedBound(
	control: RedisConnection,
	stream: string,
	withoutGroups: "everything" | "nothing",
): Promise<StreamId | undefined> {
	const last = await lastGeneratedId(control, stream);
	const groups = await groupsOf(control, stream);
	if (groups.length === 0) {
		if (withoutGroups === "nothing") return undefined;

		return last === undefined ? undefined : last.next();
	}

	let least: StreamId | undefined;
	for (const group of groups) {
		const bound = await groupBound(control, stream, group);
		if (bound === undefined) continue;

		if (least === undefined || bound.isBefore(least)) least = bound;
	}

	return least;
}

/** The first id `group` has yet to acknowledge, none once the group is destroyed, since a destroyed group is owed nothing. */
async function groupBound(
	control: RedisConnection,
	stream: string,
	group: StreamGroups[number],
): Promise<StreamId | undefined> {
	const delivered = StreamId.parse(String(group["last-delivered-id"]));

	if (group.pending === 0) return delivered.next();

	try {
		const { firstId } = await control.xPending(stream, String(group.name));
		return firstId === null
			? delivered.next()
			: StreamId.parse(String(firstId));
	} catch (cause) {
		if (isErrorCode(cause, "NOGROUP")) return undefined;

		throw cause;
	}
}

/** The id of the last entry ever added to `stream`, none once a retire has deleted it. */
async function lastGeneratedId(
	control: RedisConnection,
	stream: string,
): Promise<StreamId | undefined> {
	try {
		const info = await control.xInfoStream(stream);
		return StreamId.parse(String(info["last-generated-id"]));
	} catch (cause) {
		if (await streamDeleted(control, stream)) return undefined;

		throw cause;
	}
}
