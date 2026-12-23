import { EventId } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";
import { bySize } from "./by-size";
import { batchedNanos } from "./timing";

export function copyCosts() {
	const id = new EventId({ producer: "costs", value: "1" });

	return bySize((size) => {
		const body = Buffer.alloc(size, 120);

		return {
			redisPublishCopy: batchedNanos(() => {
				const payload = Buffer.allocUnsafeSlow(body.byteLength);

				payload.set(body);

				return payload[size - 1];
			}),
			emitFrame: batchedNanos(
				() =>
					new Envelope({
						id,
						dispatchedAt: new Date(),
						payload: body,
					}).toBytes().byteLength,
			),
		};
	});
}
