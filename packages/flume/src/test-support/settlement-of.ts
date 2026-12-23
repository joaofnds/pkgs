import { FakeDeliveredMessage } from "../testing/fake-delivered-message";

export function settlementOf(delivery: FakeDeliveredMessage) {
	return {
		acked: delivery.acked,
		nacked: delivery.nacked,
		parked: delivery.parked !== undefined,
	};
}
