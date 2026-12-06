import { describe, expect, it } from "bun:test";
import { createFlumeInstance } from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { ConnectionOptions, NatsConnection } from "@nats-io/transport-node";
import { NatsBroker } from "./nats-broker";

describe(NatsBroker, () => {
	it("dials the servers it was built with after the caller changes its options", async () => {
		const dialled: (readonly string[] | string | undefined)[] = [];
		const dial = (options?: ConnectionOptions): Promise<NatsConnection> => {
			dialled.push(options?.servers);
			return new Promise(() => {});
		};
		const servers = ["nats://first:4222"];
		const broker = new NatsBroker(
			createFlumeInstance({
				clock: new FakeClock(),
				random: new FakeRandom(0.5),
			}),
			{ servers, replicas: 1 },
			dial,
		);
		const controller = new AbortController();

		servers[0] = "nats://second:4222";
		const connecting = broker.connect(controller.signal).catch(() => {});
		controller.abort();
		await connecting;

		expect(dialled).toEqual([["nats://first:4222"]]);
	});
});
