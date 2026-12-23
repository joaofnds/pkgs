import { EventId, SystemClock } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";

export function foreignFrame(payload: string): Buffer {
	return Buffer.from(
		Envelope.encode(
			{
				id: new EventId({ producer: "billing", value: "foreign" }),
				dispatchedAt: new SystemClock().now(),
			},
			new TextEncoder().encode(payload),
		),
	);
}
