import { EventId } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";

export function envelopeFrame(payload: Uint8Array): Uint8Array {
	return Envelope.encode(
		{
			id: new EventId({ producer: "tck", value: "raw" }),
			dispatchedAt: new Date("2026-01-01T00:00:00Z"),
		},
		payload,
	);
}
