import { EventId } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/adapter/testing";

import { NAMESPACE } from "../drivers/case-names";

export function envelopeFrame(payload: Uint8Array): Uint8Array {
	return new Envelope({
		id: new EventId({ producer: NAMESPACE, value: "raw" }),
		dispatchedAt: new Date("2026-01-01T00:00:00Z"),
		payload,
	}).toBytes();
}
