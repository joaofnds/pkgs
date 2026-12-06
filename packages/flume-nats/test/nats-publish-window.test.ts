import { afterEach, describe, expect, it } from "bun:test";
import {
	Flume,
	PUBLISH_WINDOW_MAX_COUNT,
	PublishRefusedError,
	PublishUnknownError,
	Retention,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { natsBroker } from "../src/index";
import { PUBLISH_REQUEST_TIMEOUT_MS } from "../src/nats-broker";
import { topicSubject } from "../src/nats-names";
import { brokerUrl } from "./broker-url";

const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;
/** The JetStream client's own request timeout, which an adapter that passes none publishes under. */
const DRIVER_DEFAULT_TIMEOUT_MS = 5_000;

describe("NatsBroker publish window", () => {
	let flumes: Flume[] = [];

	afterEach(async () => {
		await Promise.all(flumes.map((flume) => flume.stop()));
		flumes = [];
	});

	async function started(
		url: string,
		publishDeadlineMs: number,
	): Promise<{ flume: Flume; topic: string }> {
		const topic = `orders.${random.id()}`;
		const flume = new Flume({
			namespace: "billing",
			broker: natsBroker({ servers: [url], replicas: 1 }),
			probe: new FakeProbe(),
			publishDeadlineMs,
		});
		flumes.push(flume);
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
		const { flume, topic } = await started(proxy.url, 10_000);
		const stalled = proxy.stallOn(topicSubject(new Topic(topic)));

		const emit = outcome(flume.emit(topic, 1));
		await stalled;
		await Bun.sleep(DRIVER_DEFAULT_TIMEOUT_MS + 1_000);
		proxy.resume();

		expect(await emit).toBe("stored");
	}, 20_000);

	it("holds the window slots of emits that went unknown until a flush round trip completes after their requests time out", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		const { flume, topic } = await started(proxy.url, 1_000);
		const unknown = await windowHeldPastTheDeadline(proxy, flume, topic);
		await Bun.sleep(PUBLISH_REQUEST_TIMEOUT_MS);

		const whileStalled = await outcome(flume.emit(topic, "late"));
		proxy.resume();
		await pollUntil(
			"an emit is admitted once the flush round trip completes",
			async () => (await outcome(flume.emit(topic, "after"))) === "stored",
			5_000,
		);

		expect({ unknown: new Set(unknown), whileStalled }).toEqual({
			unknown: new Set(["unknown deadline"]),
			whileStalled: "window-full",
		});
	}, 30_000);

	it("releases the window slots of emits that went unknown once the client dials again", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		const { flume, topic } = await started(proxy.url, 1_000);
		await windowHeldPastTheDeadline(proxy, flume, topic);
		await Bun.sleep(PUBLISH_REQUEST_TIMEOUT_MS);
		const whileStalled = await outcome(flume.emit(topic, "late"));

		proxy.sever();
		proxy.resume();
		await pollUntil(
			"an emit is admitted once the client dials again",
			async () => (await outcome(flume.emit(topic, "after"))) === "stored",
			10_000,
		);

		expect(whileStalled).toBe("window-full");
	}, 30_000);
});
