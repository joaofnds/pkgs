import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { waitFor } from "@joaofnds/flume-tck";
import { JsMsg } from "@nats-io/jetstream";
import { ConsumerDrain } from "./consumer-drain";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { subjectFor } from "./nats-address";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

const TOPIC = new Topic("orders");
const ADDRESS = {
	topic: TOPIC,
	subject: subjectFor(TOPIC, "drain"),
	durable: "orders__workers",
};
const CONCURRENCY = 10;

function message(seq: number): JsMsg {
	return {
		seq,
		data: new Uint8Array([seq]),
		info: { deliveryCount: 1 },
		ack: () => {},
		nak: async () => true,
	} as unknown as JsMsg;
}

async function* sourceOf(...messages: JsMsg[]): AsyncIterable<JsMsg> {
	for (const msg of messages) yield msg;
}

describe(ConsumerDrain, () => {
	let probe: RecordingBrokerProbe;

	beforeEach(() => {
		probe = new RecordingBrokerProbe();
	}, 30_000);

	it("delivers every message from the source in order", async () => {
		const delivered: string[] = [];

		await new ConsumerDrain(
			new GuardedBrokerProbe(probe),
			CONCURRENCY,
			(msg) => ({ ack: () => msg.ackAck(), nack: async () => msg.nak() }),
		).drain(
			sourceOf(message(1), message(2)),
			ADDRESS,
			async (msg) => {
				delivered.push(msg.id);
			},
			new AbortController().signal,
		);

		expect(delivered).toEqual(["1", "2"]);
		expect(probe.deliveryFailures).toEqual([]);
	});

	it("reports every failed delivery and keeps draining", async () => {
		await new ConsumerDrain(
			new GuardedBrokerProbe(probe),
			CONCURRENCY,
			(msg) => ({ ack: () => msg.ackAck(), nack: async () => msg.nak() }),
		).drain(
			sourceOf(message(1), message(2)),
			ADDRESS,
			async () => {
				throw new Error("deliver boom");
			},
			new AbortController().signal,
		);

		expect(probe.deliveryFailures).toHaveLength(2);
	});

	it("dispatches one delivery at a time at concurrency 1", async () => {
		const resolvers: Array<() => void> = [];
		let inFlight = 0;
		let maxInFlight = 0;

		const drainDone = new ConsumerDrain(
			new GuardedBrokerProbe(probe),
			1,
			(msg) => ({ ack: () => msg.ackAck(), nack: async () => msg.nak() }),
		).drain(
			sourceOf(message(1), message(2)),
			ADDRESS,
			async () => {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise<void>((resolve) => resolvers.push(resolve));
				inFlight -= 1;
			},
			new AbortController().signal,
		);

		await waitFor(() => resolvers.length === 1);
		expect(resolvers).toHaveLength(1);
		resolvers[0]();
		await waitFor(() => resolvers.length === 2);
		expect(resolvers).toHaveLength(2);
		resolvers[1]();
		await drainDone;

		expect(maxInFlight).toBe(1);
	});
	it("closes a full drain without invoking a queued delivery", async () => {
		const first = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const stopping = new AbortController();
		const delivered: string[] = [];
		const draining = new ConsumerDrain(
			new GuardedBrokerProbe(probe),
			1,
			(msg) => ({ ack: () => msg.ackAck(), nack: async () => msg.nak() }),
		).drain(
			sourceOf(message(1), message(2)),
			ADDRESS,
			async (msg) => {
				delivered.push(msg.id);
				first.resolve();
				await release.promise;
			},
			stopping.signal,
		);
		try {
			await first.promise;
			stopping.abort();
			await draining;
			expect(delivered).toEqual(["1"]);
		} finally {
			release.resolve();
		}
	});
});
