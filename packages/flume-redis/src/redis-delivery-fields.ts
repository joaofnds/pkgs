import { isReplayId, MAX_LIVE_FRAME_BYTES } from "@joaofnds/flume";
import { PAYLOAD_FIELD } from "./stream-message";

const payloadKey = Buffer.from(PAYLOAD_FIELD);

const replayKey = Buffer.from("replayId");
export function redisDeliveryFields(
	fields: readonly Buffer[],
	route: "live" | "replay" = "live",
) {
	if (route === "replay" && fields.length === 4) {
		const payloadAt = fields[0].equals(payloadKey) ? 0 : 2;
		const idAt = 2 - payloadAt;
		const rawId = fields[idAt + 1];
		const replayId = rawId.length === 64 ? rawId.toString("latin1") : undefined;
		if (
			fields[payloadAt].equals(payloadKey) &&
			fields[idAt].equals(replayKey) &&
			isReplayId(replayId)
		) {
			const body = fields[payloadAt + 1];
			return body.length <= MAX_LIVE_FRAME_BYTES
				? { body, replayId }
				: undefined;
		}
	}
	if (route === "live" && fields.length === 2 && fields[0].equals(payloadKey)) {
		const body = fields[1];
		return body.length <= MAX_LIVE_FRAME_BYTES ? { body } : undefined;
	}

	// Prefix each raw blob with its unsigned big-endian length. Keep duplicate
	// and binary field names that node-redis's object transformer would discard.
	let size = 0;
	let payload: Buffer | undefined;
	let payloadFields = 0;
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i];
		size += 4 + field.length;
		if (size > MAX_LIVE_FRAME_BYTES) return undefined;
		if (i % 2 === 0 && field.equals(payloadKey)) {
			payloadFields++;
			payload = fields[i + 1];
		}
	}
	// Earlier producers could include ancillary fields with one unambiguous payload.
	if (route === "live" && payloadFields === 1 && payload)
		return { body: payload };
	const body = Buffer.allocUnsafe(size);
	let offset = 0;
	for (const field of fields) {
		offset = body.writeUInt32BE(field.byteLength, offset);
		offset += field.copy(body, offset);
	}
	return {
		body,
		invalidFrame: {
			format: "redis-fields" as const,
			cause: new Error("Unexpected Redis stream fields"),
		},
	};
}
