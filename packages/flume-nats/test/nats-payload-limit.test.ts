import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	Broker,
	DeliveredMessage,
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
import {
	consume,
	createFlumeInstance,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { usernamePasswordAuthenticator } from "@nats-io/transport-node";
import { MaxPayloadTooSmallError, natsBroker } from "../src/index";
import { MIN_MAX_PAYLOAD_BYTES } from "../src/max-payload-too-small-error";
import { rejectionOf } from "./rejection-of";
import { ReloadableNats } from "./support/reloadable-nats";

const HOUR_MS = 60 * 60_000;
const systemClock = new SystemClock();
const unbounded = new AbortController().signal;

describe("a NATS server's maximum payload", () => {
	let server: ReloadableNats;

	beforeAll(async () => {
		server = await ReloadableNats.start(systemClock);
	});

	afterAll(() => server[Symbol.asyncDispose]());

	function broker(): Broker {
		return natsBroker({
			servers: [server.url],
			replicas: 1,
			authenticator: usernamePasswordAuthenticator(
				ReloadableNats.sharedUser,
				ReloadableNats.sharedUser,
			),
		})(createFlumeInstance({ clock: systemClock, random: new SystemRandom() }));
	}

	it("refuses a connect to a server that cannot hold the largest dead letter", async () => {
		await server.limitPayload(MIN_MAX_PAYLOAD_BYTES - 1);

		const refusal = await rejectionOf(broker().connect(unbounded));

		expect(refusal).toBeInstanceOf(MaxPayloadTooSmallError);
		expect(refusal).toMatchObject({
			maxPayload: MIN_MAX_PAYLOAD_BYTES - 1,
			required: MIN_MAX_PAYLOAD_BYTES,
		});
	});

	it("holds the largest frames under the longest names at the least it accepts", async () => {
		await server.limitPayload(MIN_MAX_PAYLOAD_BYTES);
		const connected = broker();
		await connected.connect(unbounded);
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
		await connected.topology.createTopic(
			new TopicDeclaration({
				topic,
				owner: namespace,
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			}),
		);
		await connected.topology.createPosition(sub, "new");
		const delivered = Promise.withResolvers<DeliveredMessage>();
		const consumer = await consume(connected, sub, async (msg) =>
			delivered.resolve(msg),
		);
		await connected.publish(
			topic,
			new Uint8Array(MAX_LIVE_FRAME_BYTES),
			new EventId({ producer: namespace, value: "e".repeat(128) }),
		);
		const msg = await delivered.promise;

		const hold = await msg.park(
			sub.parkingAddress(),
			new Uint8Array(MAX_PARKING_FRAME_BYTES),
			unbounded,
		);

		expect(hold).toBe("held");

		await consumer.stop();
		await connected.close(unbounded);
	});
});
