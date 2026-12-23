import { Bytes, SubscriptionAddress } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";

export class ParksWithoutDeduplication extends FakeServer {
	override park(subscription: SubscriptionAddress, frame: Bytes): void {
		this.recordParked(subscription, frame);
	}
}
