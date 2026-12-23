import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	EventId,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	Retention,
	RetryPolicy,
	Subscription,
	SystemClock,
	SystemRandom,
	Topic,
	TopicDeclaration,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import { rejectionOf } from "@joaofnds/flume-test-support";
import {
	MaxPayloadTooSmallError,
	MIN_MAX_PAYLOAD_BYTES,
} from "../src/max-payload-too-small-error";
import { ReceivedDelivery } from "../src/test-support/received-delivery";
import { asUser } from "./support/as-user";
import { BrokerSettings, OpenedBrokers } from "./support/opened-brokers";
import { ReloadableNats } from "./support/reloadable-nats";
import { RunningConsumers } from "./support/running-consumers";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60_000;
const unbounded = new AbortController().signal;

describe("a NATS server's maximum payload", () => {
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const consumers = new RunningConsumers();
	let server: ReloadableNats;
	let settings: BrokerSettings;

	beforeAll(async () => {
		server = await ReloadableNats.start(new SystemClock());
		settings = {
			servers: [server.url],
			authenticator: asUser(ReloadableNats.sharedUser),
		};
	});

	afterAll(() => server[Symbol.asyncDispose]());

	afterEach(async () => {
		await consumers.stop();
		await brokers.close();
	});

	it("refuses a connect to a server that cannot hold the largest dead letter", async () => {
		await server.limitPayload(MIN_MAX_PAYLOAD_BYTES - 1);

		const refusal = await rejectionOf(brokers.connect(settings));

		expect(refusal).toEqual(
			expect.objectContaining({
				constructor: MaxPayloadTooSmallError,
				maxPayload: MIN_MAX_PAYLOAD_BYTES - 1,
				required: MIN_MAX_PAYLOAD_BYTES,
			}),
		);
	});

	it("holds the largest frames under the longest names at the least it accepts", async () => {
		await server.limitPayload(MIN_MAX_PAYLOAD_BYTES);
		const broker = await brokers.connect(settings);
		const topic = new Topic("t".repeat(128));
		const namespace = "n".repeat(64);
		const sub = new Subscription({
			topic,
			namespace,
			name: "s".repeat(64),
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});
		await broker.topology.createTopic(
			new TopicDeclaration({
				topic,
				owner: namespace,
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			}),
		);
		await broker.topology.createPosition(sub, "new");
		const delivery = new ReceivedDelivery();
		await consumers.consume(broker, sub, delivery.receive);
		await broker.publish(
			topic,
			new Uint8Array(MAX_LIVE_FRAME_BYTES),
			new EventId({ producer: namespace, value: "e".repeat(128) }),
		);
		const msg = await delivery.message;

		const hold = await msg.park(
			new Uint8Array(MAX_PARKING_FRAME_BYTES),
			unbounded,
		);

		expect(hold).toBe("held");
	});
});
