import { describe, expect, it } from "bun:test";
import {
	Flume,
	PublishRefusedError,
	PublishUnknownError,
	Retention,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe, PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { jetstream } from "@nats-io/jetstream";
import { connect, NatsConnection, TimeoutError } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { topicSubject } from "../src/nats-names";
import { PUBLISH_REQUEST_TIMEOUT_MS } from "../src/repeated-while-in-process";
import { brokerUrl } from "./broker-url";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;

describe.concurrent("NatsBroker publish window", () => {
	/** A second client through the proxy, connected before it stalls, whose requests the stall holds as it holds the adapter's. */
	async function witnessThrough(
		proxy: FaultProxy,
		running: AsyncDisposableStack,
	): Promise<NatsConnection> {
		const witness = await connect({ servers: proxy.url });
		running.defer(() => witness.close());
		return witness;
	}

	/** Publishes through the stalled proxy and settles once the publish times out, under `timeout` or, without one, under the client's own default. */
	function timedOut(
		witness: NatsConnection,
		topic: string,
		options: { readonly timeout?: number } = {},
	): Promise<unknown> {
		return jetstream(witness)
			.publish(topicSubject(new Topic(topic)), "witness", options)
			.then(
				() => "answered",
				(error: unknown) => error,
			);
	}

	async function started(
		url: string,
		publishDeadlineMs: number,
		running: AsyncDisposableStack,
	): Promise<{ flume: Flume; topic: string }> {
		const topic = `orders.${random.id()}`;
		const flume = new Flume({
			namespace: "billing",
			broker: natsBroker({ servers: [url], replicas: 1 }),
			probe: new FakeProbe(),
			publishDeadlineMs,
		});
		running.defer(() => flume.stop());
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		await flume.start();
		return { flume, topic };
	}

	function outcome(emit: Promise<void>): Promise<unknown> {
		return emit.then(
			() => "stored",
			(error: unknown) => {
				if (error instanceof PublishRefusedError) return error.reason;
				if (error instanceof PublishUnknownError)
					return `unknown ${error.reason}`;
				return error;
			},
		);
	}

	/** Fills the window with emits the stalled proxy holds, and waits until each is unknown. */
	async function windowHeldPastTheDeadline(
		proxy: FaultProxy,
		flume: Flume,
		topic: string,
	): Promise<unknown[]> {
		const stalled = proxy.stallOn(topicSubject(new Topic(topic)));
		const emits = Array.from({ length: PUBLISH_WINDOW_MAX_COUNT }, (_, order) =>
			outcome(flume.emit(topic, order)),
		);
		await stalled;
		return Promise.all(emits);
	}

	it("resolves an emit whose acknowledgement arrives past the client's default request timeout but inside the publish deadline", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		await using running = new AsyncDisposableStack();
		const { flume, topic } = await started(proxy.url, 10_000, running);
		const witness = await witnessThrough(proxy, running);
		const stalled = proxy.stallOn(topicSubject(new Topic(topic)));

		const emit = outcome(flume.emit(topic, 1));
		await stalled;
		const underTheDefault = await timedOut(witness, topic);
		proxy.resume();

		expect({ underTheDefault, emit: await emit }).toEqual({
			underTheDefault: expect.any(TimeoutError),
			emit: "stored",
		});
	});

	it("holds the window slots of emits that went unknown until a flush round trip completes after their requests time out", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		await using running = new AsyncDisposableStack();
		const { flume, topic } = await started(proxy.url, 1_000, running);
		const witness = await witnessThrough(proxy, running);
		const unknown = await windowHeldPastTheDeadline(proxy, flume, topic);
		const pastTheRequests = await timedOut(witness, topic, {
			timeout: PUBLISH_REQUEST_TIMEOUT_MS,
		});

		const whileStalled = await outcome(flume.emit(topic, "late"));
		proxy.resume();
		await pollUntil(
			"an emit is admitted once the flush round trip completes",
			async () => (await outcome(flume.emit(topic, "after"))) === "stored",
			5_000,
			systemClock,
		);

		expect({
			unknown: new Set(unknown),
			pastTheRequests,
			whileStalled,
		}).toEqual({
			unknown: new Set(["unknown deadline"]),
			pastTheRequests: expect.any(TimeoutError),
			whileStalled: "window-full",
		});
	});

	it("releases the window slots of emits that went unknown once the client dials again", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		await using running = new AsyncDisposableStack();
		const { flume, topic } = await started(proxy.url, 1_000, running);
		const witness = await witnessThrough(proxy, running);
		await windowHeldPastTheDeadline(proxy, flume, topic);
		const pastTheRequests = await timedOut(witness, topic, {
			timeout: PUBLISH_REQUEST_TIMEOUT_MS,
		});
		const whileStalled = await outcome(flume.emit(topic, "late"));

		proxy.sever();
		proxy.resume();
		await pollUntil(
			"an emit is admitted once the client dials again",
			async () => (await outcome(flume.emit(topic, "after"))) === "stored",
			10_000,
			systemClock,
		);

		expect({ pastTheRequests, whileStalled }).toEqual({
			pastTheRequests: expect.any(TimeoutError),
			whileStalled: "window-full",
		});
	}, 30_000);
});
