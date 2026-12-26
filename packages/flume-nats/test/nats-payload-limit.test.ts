import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import { EventId, Retention, SystemClock, SystemRandom } from "@joaofnds/flume";
import { disposeInTurn, rejectionOf } from "@joaofnds/flume-test-support";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	TopicDeclaration,
} from "@joaofnds/flume/adapter";

import {
	MaxPayloadTooSmallError,
	MIN_MAX_PAYLOAD_BYTES,
} from "../src/max-payload-too-small-error";
import { NatsBroker } from "../src/nats-broker";
import { ReceivedDelivery } from "../src/test-support/received-delivery";
import { asUser } from "./support/as-user";
import { longestNames } from "./support/longest-names";
import { BrokerSettings, OpenedBrokers } from "./support/opened-brokers";
import { ReloadableNats } from "./support/reloadable-nats";
import { RunningConsumers } from "./support/running-consumers";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60_000;
const unbounded = new AbortController().signal;

describe(NatsBroker, () => {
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

	afterEach(() => disposeInTurn(consumers, brokers));

	it("holds the largest frames under the longest names at the smallest maximum payload it accepts", async () => {
		await server.limitPayload(MIN_MAX_PAYLOAD_BYTES);
		const broker = await brokers.connect(settings);
		const { topic, subscription } = longestNames();
		await broker.topology.createTopic(
			new TopicDeclaration({
				topic,
				owner: subscription.namespace,
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			}),
		);
		await broker.topology.createPosition(subscription, "new");
		const delivery = new ReceivedDelivery();
		await consumers.consume(broker, subscription, delivery.receive);
		await broker.publish(
			topic,
			new Uint8Array(MAX_LIVE_FRAME_BYTES),
			new EventId({ producer: subscription.namespace, value: "e".repeat(128) }),
		);
		const msg = await delivery.message;

		const hold = await msg.park(
			new Uint8Array(MAX_PARKING_FRAME_BYTES),
			unbounded,
		);

		expect(hold).toBe("held");
	});

	describe("when the server cannot hold the largest dead letter", () => {
		it("refuses to connect", async () => {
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
	});
});
