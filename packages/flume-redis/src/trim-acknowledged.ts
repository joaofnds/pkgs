import { groupsOf, isNoSuchKey, RedisConnection } from "./redis-connection";
import { StreamId } from "./stream-id";

const TRIM_STEP = 10_000;

/**
 * Removes the prefix of `stream` every group of it has acknowledged. A stream
 * no group reads loses everything or nothing, as `withoutGroups` says. The
 * last id is read before the groups, so a group created between the two reads
 * starts at or after that id and loses nothing to the trim.
 */
export async function trimAcknowledged(
	control: RedisConnection,
	stream: string,
	withoutGroups: "everything" | "nothing",
): Promise<void> {
	const bound = await acknowledgedBound(control, stream, withoutGroups);
	if (bound === undefined) return;

	const id = bound.toString();
	while (
		(await control.xTrim(stream, "MINID", id, {
			strategyModifier: "~",
			LIMIT: TRIM_STEP,
		})) > 0
	);
	await control.xTrim(stream, "MINID", id);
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
		const delivered = StreamId.parse(String(group["last-delivered-id"]));
		const pending =
			group.pending > 0
				? (await control.xPending(stream, String(group.name))).firstId
				: null;
		const bound =
			pending === null ? delivered.next() : StreamId.parse(String(pending));
		if (least === undefined || bound.isBefore(least)) least = bound;
	}
	return least;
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
		if (isNoSuchKey(cause)) return undefined;
		throw cause;
	}
}
