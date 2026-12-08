import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";
import {
	deliveryEvidenceScenario,
	FaultProxy,
	faultUnderLoadScenario,
	pollUntil,
	StoredEvents,
} from "@joaofnds/flume-test-support";
import { createClient, RESP_TYPES } from "redis";
import { redisBroker } from "../src/index";
import { ENVELOPE_FIELD, topicStreamKey } from "../src/redis-keys";
import { brokerUrl } from "./broker-url";

const random = new SystemRandom();
const LEASE_MS = 5_000;
const BLIP_MS = 2_000;

function elapsed(ms: number): Promise<void> {
	const done = Promise.withResolvers<void>();
	new SystemClock().after(ms, done.resolve);
	return done.promise;
}

describe("RedisBroker under the fault scenarios", () => {
	let inspector: ReturnType<typeof createClient>;

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
	});

	afterAll(() => inspector.destroy());

	/** Reads the topic's stream apart from flume. */
	const storedEvents: StoredEvents = {
		has: async ({ topic, eventId }) => {
			const entries = await inspector
				.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
				.xRange(topicStreamKey(new Topic(topic)), "-", "+");
			return (entries ?? []).some(
				({ message }) =>
					Envelope.parse(message[ENVELOPE_FIELD]).id.value === eventId,
			);
		},
	};

	it.each([
		{ interruptBeforeAck: false, interrupted: 0 },
		{ interruptBeforeAck: true, interrupted: 1 },
	])(
		"reports each event settled once across a cut and a restart, interrupting a handler: $interruptBeforeAck",
		async ({ interruptBeforeAck, interrupted }) => {
			using proxy = await FaultProxy.start(brokerUrl());

			const evidence = await deliveryEvidenceScenario({
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				settleWithinMs: LEASE_MS + 10_000,
				interruptBeforeAck,
				storedEvents,
				broker: (phase) =>
					redisBroker({
						url: phase === "initial" ? proxy.url : brokerUrl(),
					}),
				cut: async () => {
					proxy.refuseNew();
					proxy.sever();
				},
			});

			expect(evidence).toEqual({
				normal: { deliveries: 1, effects: 1, parking: 0 },
				parked: { deliveries: 1, effects: 0, parking: 1 },
				interrupted: {
					deliveries: 2 * interrupted,
					effects: interrupted,
					parking: 0,
				},
			});
		},
		60_000,
	);

	it("takes every confirmed emit to its effect once across a blip, reporting the broker disconnected and back", async () => {
		using proxy = await FaultProxy.start(brokerUrl());

		const evidence = await faultUnderLoadScenario({
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			deliverWithinMs: LEASE_MS + 15_000,
			confirmAgainWithinMs: 15_000,
			broker: redisBroker({ url: proxy.url }),
			storedEvents,
			fault: async () => {
				proxy.refuseNew();
				proxy.sever();
				await elapsed(BLIP_MS);
				proxy.acceptNew();
			},
		});

		expect({
			connectedStates: evidence.connectedStates,
			everyConfirmedEmitTookEffect:
				evidence.effects >=
				evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		}).toEqual({
			connectedStates: [true, false, true],
			everyConfirmedEmitTookEffect: true,
		});
	}, 60_000);

	it("takes every confirmed emit to its effect once after its connections hang", async () => {
		using proxy = await FaultProxy.start(brokerUrl());

		const evidence = await faultUnderLoadScenario({
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			deliverWithinMs: LEASE_MS + 15_000,
			confirmAgainWithinMs: 15_000,
			broker: redisBroker({ url: proxy.url }),
			storedEvents,
			fault: async () => {
				proxy.holdNew();
				proxy.sever();
				await pollUntil(
					"the broker dials the peer that never answers",
					() => proxy.connectionsHeld > 0,
					10_000,
				);
				proxy.acceptNew();
			},
		});

		expect(evidence.effects).toBeGreaterThanOrEqual(
			evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		);
	}, 60_000);
});
