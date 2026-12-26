import { describe, expect, it } from "bun:test";

import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { NatsBroker } from "./nats-broker";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { UnansweredDials } from "./test-support/unanswered-dials";

describe(NatsBroker, () => {
	it("dials the servers it was built with after the caller changes its options", async () => {
		const dials = new UnansweredDials();
		const servers = ["nats://first:4222"];
		const broker = new NatsBroker(
			createFlumeInstance({
				clock: new FakeClock(),
				random: new FakeRandom(0.5),
			}),
			{ servers, replicas: 1, probe: new RecordingBrokerProbe() },
			dials.dial,
		);
		const controller = new AbortController();

		servers[0] = "nats://second:4222";
		const connecting = broker.connect(controller.signal).catch(() => {});
		controller.abort();
		await connecting;

		expect(dials.servers).toEqual([["nats://first:4222"]]);
	});
});
