import { FakeClock, FakeServer } from "@joaofnds/flume/testing";

import { ContractFixture } from "../src/contract-fixture";
import { fakeBrokerServer } from "./fake-broker-server";
import { SetUp } from "./set-up";

const DELIVERY_TIMEOUT_MS = 1_000;

export function fixtureOn(
	clock: FakeClock,
	...setUps: SetUp[]
): ContractFixture {
	let connected = 0;
	return new ContractFixture({
		server: fakeBrokerServer({
			clock,
			server: new FakeServer({ clock }),
			decorate: (healthy) => {
				const broker = setUps[connected](healthy);

				connected += 1;

				return broker;
			},
		}),
		deliveryTimeoutMs: DELIVERY_TIMEOUT_MS,
		retryLatenessMs: 0,
		gapCountBound: "exact",
	});
}
