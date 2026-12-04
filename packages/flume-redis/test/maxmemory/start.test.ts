import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Flume, SystemRandom } from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../../src/index";
import { brokerUrl } from "../broker-url";
import { ServerFaults } from "../server-faults";

const random = new SystemRandom();

describe("RedisBroker over maxmemory", () => {
	let inspector: ReturnType<typeof createClient>;
	let faults: ServerFaults;
	let flumes: Flume[] = [];

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
		faults = new ServerFaults(inspector);
	});

	afterAll(() => inspector.destroy());

	afterEach(async () => {
		await Promise.all(flumes.map((flume) => flume.stop()));
		flumes = [];
	});

	function instance(): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: brokerUrl() }),
			probe: new FakeProbe(),
		});
		flumes.push(flume);
		return flume;
	}

	it("starts over the topic and subscription a deploy step declared and handles what the topic holds", async () => {
		const topic = `orders.${random.id()}`;
		const deploy = instance();
		deploy.topic(topic);
		deploy.on(topic, "charge", new RecordingHandler());
		await deploy.declare();
		const producer = instance();
		await producer.start();
		await producer.emit(topic, 1);
		await using _ = await faults.overMaxmemory();
		const handler = new RecordingHandler();
		const app = instance();
		app.topic(topic);
		app.on(topic, "charge", handler);

		await app.start();

		await pollUntil(
			"the subscription handles the event",
			() => handler.events.length > 0,
			5_000,
		);
		expect({
			states: app.status().subscriptions.map(({ state }) => state.status),
			handled: handler.events.map((event) => event.payload),
		}).toEqual({ states: ["running"], handled: [1] });
	});
});
