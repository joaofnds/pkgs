import { FakeBroker } from "@joaofnds/flume/testing";

import { SetUp } from "./set-up";

export function holdingItsClose(held: PromiseWithResolvers<FakeBroker>): SetUp {
	return (broker) => {
		broker.holdCloses();
		held.resolve(broker);

		return broker;
	};
}
