import { Bytes } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";
import { FakeServerState } from "@joaofnds/flume/adapter/testing";

export class ParksWithoutDeduplication extends FakeServerState {
	override park(subscription: SubscriptionAddress, frame: Bytes): void {
		this.recordParked(subscription, frame);
	}
}
