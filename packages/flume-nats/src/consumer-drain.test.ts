import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { waitFor } from "@joaofnds/flume-tck";
import { JsMsg } from "@nats-io/jetstream";
import { ClosedConnectionError } from "@nats-io/nats-core";
import { ConsumerDrain } from "./consumer-drain";
import { ConsumerEndedError } from "./consumer-ended-error";
import { subjectFor } from "./subject";
import { FakeConnection } from "./test-support/fake-connection";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

const TOPIC = new Topic("orders");
const DURABLE = "orders__workers";
const CONCURRENCY = 10;
const STOP_REQUESTED = () => true;
const NO_STOP_REQUESTED = () => false;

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

async function* sourceFailingWith(
	error: unknown,
	...messages: JsMsg[]
): AsyncIterable<JsMsg> {
	for (const msg of messages) yield msg;
	throw error;
}

describe(ConsumerDrain, () => {
	let probe: RecordingBrokerProbe;
	let connection: FakeConnection;

	beforeEach(() => {
		probe = new RecordingBrokerProbe();
		connection = new FakeConnection();
	}, 30_000);

	it("delivers every message from the source in order", async () => {
		const delivered: string[] = [];

		await new ConsumerDrain(
			probe,
			CONCURRENCY,
			connection,
			STOP_REQUESTED,
		).drain(sourceOf(message(1), message(2)), TOPIC, DURABLE, async (msg) => {
			delivered.push(msg.id);
		});

		expect(delivered).toEqual(["1", "2"]);
		expect(probe.deliveryFailures).toEqual([]);
	});

	it("reports every failed delivery and keeps draining", async () => {
		await new ConsumerDrain(
			probe,
			CONCURRENCY,
			connection,
			STOP_REQUESTED,
		).drain(sourceOf(message(1), message(2)), TOPIC, DURABLE, async () => {
			throw new Error("deliver boom");
		});

		expect(probe.deliveryFailures).toHaveLength(2);
	});

	it("reports a source failure as a consumer stop", async () => {
		const failure = new Error("permission violation");

		await new ConsumerDrain(
			probe,
			CONCURRENCY,
			connection,
			NO_STOP_REQUESTED,
		).drain(
			sourceFailingWith(failure, message(1)),
			TOPIC,
			DURABLE,
			async () => {},
		);

		expect(probe.consumerStoppedCalls).toEqual([
			{ subject: subjectFor(TOPIC.name), durable: DURABLE, error: failure },
		]);
	});

	it("dispatches one delivery at a time at concurrency 1", async () => {
		const resolvers: Array<() => void> = [];
		let inFlight = 0;
		let maxInFlight = 0;

		const drainDone = new ConsumerDrain(
			probe,
			1,
			connection,
			STOP_REQUESTED,
		).drain(sourceOf(message(1), message(2)), TOPIC, DURABLE, async () => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise<void>((resolve) => resolvers.push(resolve));
			inFlight -= 1;
		});

		await waitFor(() => resolvers.length === 1);
		expect(resolvers).toHaveLength(1);
		resolvers[0]();
		await waitFor(() => resolvers.length === 2);
		expect(resolvers).toHaveLength(2);
		resolvers[1]();
		await drainDone;

		expect(maxInFlight).toBe(1);
	});

	describe("when a stop was requested", () => {
		it("reports no consumer stop when the source ends cleanly", async () => {
			await new ConsumerDrain(
				probe,
				CONCURRENCY,
				connection,
				STOP_REQUESTED,
			).drain(sourceOf(message(1)), TOPIC, DURABLE, async () => {});

			expect(probe.consumerStoppedCalls).toEqual([]);
		});

		it("reports no consumer stop when the connection closes with work in flight", async () => {
			await new ConsumerDrain(
				probe,
				CONCURRENCY,
				connection,
				STOP_REQUESTED,
			).drain(
				sourceFailingWith(new ClosedConnectionError(), message(1)),
				TOPIC,
				DURABLE,
				async () => {},
			);

			expect(probe.consumerStoppedCalls).toEqual([]);
		});
	});

	describe("when no stop was requested", () => {
		it("reports the connection's close cause when the source ends cleanly", async () => {
			const cause = new Error("connection refused");
			connection.closeWith(cause);

			await new ConsumerDrain(
				probe,
				CONCURRENCY,
				connection,
				NO_STOP_REQUESTED,
			).drain(sourceOf(message(1)), TOPIC, DURABLE, async () => {});

			expect(probe.consumerStoppedCalls).toEqual([
				{ subject: subjectFor(TOPIC.name), durable: DURABLE, error: cause },
			]);
		});

		it("reports the connection's close cause when the source throws a closed-connection error", async () => {
			const cause = new Error("connection refused");
			connection.closeWith(cause);

			await new ConsumerDrain(
				probe,
				CONCURRENCY,
				connection,
				NO_STOP_REQUESTED,
			).drain(
				sourceFailingWith(new ClosedConnectionError(), message(1)),
				TOPIC,
				DURABLE,
				async () => {},
			);

			expect(probe.consumerStoppedCalls).toEqual([
				{ subject: subjectFor(TOPIC.name), durable: DURABLE, error: cause },
			]);
		});

		it("reports an ended consumer when the source ends with the connection open", async () => {
			await new ConsumerDrain(
				probe,
				CONCURRENCY,
				connection,
				NO_STOP_REQUESTED,
			).drain(sourceOf(message(1)), TOPIC, DURABLE, async () => {});

			expect(probe.consumerStoppedCalls).toEqual([
				{
					subject: subjectFor(TOPIC.name),
					durable: DURABLE,
					error: new ConsumerEndedError(),
				},
			]);
		});

		it("reports while every delivery slot is held by a hung handler", async () => {
			const cause = new Error("connection refused");
			let release = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const drained = new ConsumerDrain(
				probe,
				1,
				connection,
				NO_STOP_REQUESTED,
			).drain(sourceOf(message(1), message(2)), TOPIC, DURABLE, () => held);

			connection.closeWith(cause);

			await waitFor(() => probe.consumerStoppedCalls.length > 0);
			expect(probe.consumerStoppedCalls).toEqual([
				{ subject: subjectFor(TOPIC.name), durable: DURABLE, error: cause },
			]);
			release();
			await drained;
		});

		describe("when the connection closes without a cause", () => {
			it("reports an ended consumer when the source ends cleanly", async () => {
				connection.closeWith();

				await new ConsumerDrain(
					probe,
					CONCURRENCY,
					connection,
					NO_STOP_REQUESTED,
				).drain(sourceOf(message(1)), TOPIC, DURABLE, async () => {});

				expect(probe.consumerStoppedCalls).toEqual([
					{
						subject: subjectFor(TOPIC.name),
						durable: DURABLE,
						error: new ConsumerEndedError(),
					},
				]);
			});

			it("reports an ended consumer when the source throws a closed-connection error", async () => {
				connection.closeWith();

				await new ConsumerDrain(
					probe,
					CONCURRENCY,
					connection,
					NO_STOP_REQUESTED,
				).drain(
					sourceFailingWith(new ClosedConnectionError(), message(1)),
					TOPIC,
					DURABLE,
					async () => {},
				);

				expect(probe.consumerStoppedCalls).toEqual([
					{
						subject: subjectFor(TOPIC.name),
						durable: DURABLE,
						error: new ConsumerEndedError(),
					},
				]);
			});
		});
	});
});
