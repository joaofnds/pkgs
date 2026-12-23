import { type Bytes, EventId } from "../index";
import { envelopeBytes } from "./envelope-bytes";
import { jsonBytes } from "./json-bytes";

export const JSON_EVENT_ID = new EventId({
	producer: "fixture",
	value: "event",
});

export function jsonEnvelope(
	payload: unknown,
	dispatchedAt: Date = new Date(0),
): Bytes {
	return envelopeBytes(JSON_EVENT_ID, jsonBytes(payload), dispatchedAt);
}
