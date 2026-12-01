import { describe, expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor, waitForResult } from "@joaofnds/flume-tck";
import { NatsTopology } from "../src";
import { NatsHarness } from "./support/nats-harness";
import {
	fixtureManifest,
	RegisteredFixture,
} from "./support/registered-topology";

const LEASE_MS = 15000;
const EPISODE_MS = 1000;
const RETENTION_MS = LEASE_MS + EPISODE_MS + 1000;
const YOUNGER_BY_MS = 5000;

function shortEpisodeSubscription() {
	return new Subscription({
		topic: new Topic(uniqueTopic()),
		namespace: "parking",
		name: "orders",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		execution: { handlerDeadlineMs: 1000, slots: 1 },
		parkingRetry: { episodeTimeoutMs: EPISODE_MS },
		handler: { async handle() {} },
	});
}

function parkedFrame(msg: DeliveredMessage, parking: Topic) {
	return new DeadLetter({
		body: msg.body,
		details: {
			destination: parking.key(),
			source: { cause: "invalid-envelope", brokerId: msg.id },
			deliveryCount: 1,
			parkedAt: new Date(),
			handlerInvoked: false,
		},
	}).toBytes();
}

describe("NatsTopology", () => {
	describe("parkingRetentionMs", () => {
		it("removes a parked record older than the retention and keeps a younger one", async () => {
			await using harness = await NatsHarness.start("shared", {
				generation: uniqueTopic(),
			});
			const sub = shortEpisodeSubscription();
			const topology = await harness.provision({
				subscriptions: [sub],
				ackWaitMs: LEASE_MS,
				parkingRetentionMs: RETENTION_MS,
			});
			const member = topology.manifest.requireSubscription(sub);
			const sink = topology.streamReceipt(member.parking).stream;
			const broker = await harness.startBroker();
			let delivery = Promise.withResolvers<DeliveredMessage>();
			await broker.consume(sub, async (msg) => {
				delivery.resolve(msg);
			});
			const park = async () => {
				delivery = Promise.withResolvers();
				await broker.publish(sub.topic, Uint8Array.of(1));
				const msg = await waitForResult(delivery.promise, "a delivery");
				await msg.park(member.parking, parkedFrame(msg, member.parking));
			};
			await park();
			await Bun.sleep(YOUNGER_BY_MS);
			await park();

			await waitFor(
				async () => (await harness.jsm.streams.info(sink)).state.messages < 2,
				{ timeout: RETENTION_MS, interval: 250 },
			);

			expect((await harness.jsm.streams.info(sink)).state).toMatchObject({
				messages: 1,
				first_seq: 2,
			});
		}, 40000);

		it("sets the age on the member's parking stream only", async () => {
			await using harness = await NatsHarness.start("shared", {
				generation: uniqueTopic(),
			});
			const sub = shortEpisodeSubscription();

			const topology = await harness.provision({
				subscriptions: [sub],
				ackWaitMs: LEASE_MS,
				parkingRetentionMs: RETENTION_MS,
			});

			const member = topology.manifest.requireSubscription(sub);
			const maxAge = async (topic: Topic, route?: "replay" | "control") =>
				(await topology.inspectStream(harness.jsm, topic, route)).config
					.max_age;
			expect({
				live: await maxAge(member.topic),
				parking: await maxAge(member.parking),
				replay: await maxAge(member.parking, "replay"),
				control: await maxAge(member.parking, "control"),
			}).toEqual({
				live: 0,
				parking: RETENTION_MS * 1_000_000,
				replay: 0,
				control: 0,
			});
		});

		describe("when the parking stream was provisioned with another retention", () => {
			it("refuses the stream as drift", async () => {
				await using harness = await NatsHarness.start("shared", {
					generation: uniqueTopic(),
				});
				const sub = shortEpisodeSubscription();
				const fixture = await RegisteredFixture.setup(harness.jsm, {
					generation: harness.generation,
					subscriptions: [sub],
					ackWaitMs: LEASE_MS,
					parkingRetentionMs: RETENTION_MS,
				});
				const member = fixture.manifest.requireSubscription(sub);
				const runtime = new NatsTopology(
					fixture.manifest,
					{ streams: fixture.streams, consumers: fixture.consumers },
					{ ...fixture.options, parkingRetentionMs: RETENTION_MS + 1 },
				);

				const inspection = runtime.inspectStream(harness.jsm, member.parking);

				await expect(inspection).rejects.toMatchObject({
					name: "TopologyMismatchError",
					field: "nats.topology.stream.max_age",
					requirement: "compatible with the registered topology",
				});
			});
		});

		describe("when the retention is at or below a member's parking episode plus the lease", () => {
			it.each([LEASE_MS + EPISODE_MS, 1])(
				"refuses %p at construction",
				(parkingRetentionMs) => {
					const manifest = fixtureManifest({
						subscriptions: [shortEpisodeSubscription()],
					});

					const construct = () =>
						new NatsTopology(
							manifest,
							{ streams: [], consumers: [] },
							{ ackWaitMs: LEASE_MS, parkingRetentionMs },
						);

					expect(construct).toThrow(
						expect.objectContaining({
							name: "InvalidFlumeConfigurationError",
							field: "nats.topology.parkingRetentionMs",
							requirement: `above ${LEASE_MS + EPISODE_MS} ms, the parking episode plus the lease`,
						}),
					);
				},
			);

			it("accepts one millisecond above it", () => {
				const manifest = fixtureManifest({
					subscriptions: [shortEpisodeSubscription()],
				});

				const topology = new NatsTopology(
					manifest,
					{ streams: [], consumers: [] },
					{
						ackWaitMs: LEASE_MS,
						parkingRetentionMs: LEASE_MS + EPISODE_MS + 1,
					},
				);

				expect(topology.profile.parkingRetentionMs).toBe(
					LEASE_MS + EPISODE_MS + 1,
				);
			});
		});
	});
});
