import {
	InvalidDeadLetterError,
	ParkedEntry,
	ParkingPage,
	ParkingStore,
	SubscriptionAddress,
	TopologyLostError,
	TopologyReadRefusedError,
	unlistedPosition,
} from "@joaofnds/flume";
import { RESP_TYPES } from "redis";
import { isErrorCode, RedisConnection } from "./redis-connection";
import { DEAD_LETTER_FIELD, parkingStreamKey } from "./redis-keys";

const BINARY_REPLIES = { [RESP_TYPES.BLOB_STRING]: Buffer };
const STREAM_ID = /^(0|[1-9][0-9]*)-(0|[1-9][0-9]*)$/;
const MAX_ID_PART = 2n ** 64n - 1n;
const LAST_STREAM_ID = `${MAX_ID_PART}-${MAX_ID_PART}`;

export class RedisParkingStore implements ParkingStore {
	constructor(private readonly control: RedisConnection) {}

	async list(
		subscription: SubscriptionAddress,
		page: ParkingPage,
	): Promise<readonly ParkedEntry[]> {
		if (!this.control.isReady)
			throw new TopologyReadRefusedError("disconnected");
		if (page.after !== undefined) requireStreamId(page.after);
		if (page.after === LAST_STREAM_ID) return [];

		const start = page.after === undefined ? "-" : `(${page.after}`;
		const entries = await this.control
			.withTypeMapping(BINARY_REPLIES)
			.xRange(parkingStreamKey(subscription), start, "+", {
				COUNT: page.limit,
			})
			.catch((cause: unknown) => {
				if (isErrorCode(cause, "NOPERM"))
					throw new TopologyReadRefusedError("permission", cause);
				if (isErrorCode(cause, "WRONGTYPE")) throw new TopologyLostError(cause);
				throw cause;
			});

		return (entries ?? []).map(({ id, message }) =>
			parkedEntry(id.toString(), message),
		);
	}
}

function requireStreamId(position: string): void {
	const parts = STREAM_ID.exec(position);
	if (
		parts === null ||
		BigInt(parts[1]) > MAX_ID_PART ||
		BigInt(parts[2]) > MAX_ID_PART
	)
		throw unlistedPosition();
}

function parkedEntry(
	position: string,
	fields: Record<string, unknown>,
): ParkedEntry {
	const frame = fields[DEAD_LETTER_FIELD];
	if (Object.keys(fields).length !== 1 || !(frame instanceof Buffer))
		return {
			kind: "unreadable",
			position,
			error: new InvalidDeadLetterError("fields"),
		};

	return { kind: "frame", position, frame };
}
