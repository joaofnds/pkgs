import { EventId, SystemClock } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/adapter/testing";

export function foreignFrame(payload: string): Buffer {
	return Buffer.from(
		new Envelope({
			id: new EventId({ producer: "billing", value: "foreign" }),
			dispatchedAt: new SystemClock().now(),
			payload: new TextEncoder().encode(payload),
		}).toBytes(),
	);
}
