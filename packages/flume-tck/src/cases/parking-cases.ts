import { Codec, JsonCodec, PermanentFailure } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

const json = new JsonCodec();
const undecodable: Codec = {
	encodeInto: (value, destination) => json.encodeInto(value, destination),
	decode: () => {
		throw new PermanentFailure("the payload cannot be decoded");
	},
};

export const parkingCases = {
	"parks a delivery whose handler throws PermanentFailure on its first delivery":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const handler = fixture.handler(async () => {
				throw new PermanentFailure("the order cannot be charged");
			});
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler);
			await app.start();

			await app.emit(fixture.topic, 1);
			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
			);

			assertClaim({
				claim:
					"the handler runs once, then the delivery parks as a permanent failure",
				actual: {
					runs: handler.events.items.map((event) => event.deliveryCount),
					parked: probe.parkedCalls.map((call) => call.cause),
				},
				expected: { runs: [1], parked: ["permanent-failure"] },
			});
		},

	"parks a delivery its codec refuses with PermanentFailure on its first delivery without running its handler":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe, codec: undecodable });
			const handler = fixture.handler();
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler);
			await app.start();

			await app.emit(fixture.topic, 1);
			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
			);

			assertClaim({
				claim:
					"the delivery parks at once as an invalid envelope and its handler never runs",
				actual: {
					runs: handler.events.items.length,
					parked: probe.parkedCalls.map((call) => [
						call.cause,
						call.msg.deliveryCount,
					]),
				},
				expected: { runs: 0, parked: [["invalid-envelope", 1]] },
			});
		},
};
