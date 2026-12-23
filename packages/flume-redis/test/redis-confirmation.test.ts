import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	PublishUnknownError,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { AppendOnlyFileRequiredError } from "../src/append-only-file-required-error";
import { RedisBroker } from "../src/redis-broker";
import { RedisConfirmation } from "../src/redis-broker-options";
import { topicStreamKey } from "../src/redis-keys";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { CONFIRMATION_TIMEOUT_MS } from "../src/write-confirmation";
import { monitored } from "./monitored-commands";
import { BillingInstances } from "./support/billing-instances";
import { confirmingInstance } from "./support/confirming-instance";
import { InspectedServer } from "./support/inspected-server";
import { OpenedBrokers } from "./support/opened-brokers";
import { ReplicatedServer } from "./support/replicated-server";
import { serverConfig } from "./support/server-config";
import { settlementOf } from "./support/settlement-of";

const ROUND_TRIP_AND_EMIT_MS = 1_000;

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	describe("confirmation", () => {
		let replicated: ReplicatedServer;
		const instances = new BillingInstances();
		const brokers = new OpenedBrokers();

		beforeAll(async () => {
			replicated = await ReplicatedServer.start();
		}, 120_000);

		afterEach(async () => {
			await replicated.resumeReplica().catch(() => {});
			await Promise.all([instances.stop(), brokers.close()]);
		});

		afterAll(async () => {
			await replicated[Symbol.asyncDispose]();
		});

		it("resolves an emit under confirmation by one replica only once the paused replica resumes", async () => {
			const topic = `orders.${random.id()}`;
			const flume = await confirmingInstance(instances, {
				url: replicated.url,
				topic,
				confirm: { replicas: 1 },
			});
			await replicated.pauseReplica();

			const emit = flume.emit(topic, { order: 1 });
			const isSettled = settlementOf(emit);
			await replicated.primary.connections.untilEmitWaitsForReplicas();
			const settledWhilePaused = isSettled();
			await replicated.resumeReplica();

			expect(settledWhilePaused).toBe(false);
			expect(await emit).toBeUndefined();
		});

		it("confirms by the number of replicas it started with after the caller changes its options", async () => {
			const confirm = { replicas: 1 };
			const topic = `orders.${random.id()}`;
			const flume = await confirmingInstance(instances, {
				url: replicated.url,
				topic,
				confirm,
			});

			confirm.replicas = 2;

			expect(await flume.emit(topic, { order: 1 })).toBeUndefined();
		});

		it("holds a deduplicated retry from another instance under confirmation by one replica until the paused replica resumes", async () => {
			const topic = `orders.${random.id()}`;
			const setup = {
				url: replicated.url,
				topic,
				confirm: { replicas: 1 },
				deduplication: true,
			};
			const flume = await confirmingInstance(instances, setup);
			const other = await confirmingInstance(instances, setup);
			await replicated.pauseReplica();
			const first = await rejectionOf(
				flume.emit(topic, { order: 1 }, { id: "order-1" }),
			);

			const retry = other.emit(topic, { order: 1 }, { id: "order-1" });
			const isSettled = settlementOf(retry);
			await replicated.primary.connections.untilEmitWaitsForReplicas();
			const settledWhilePaused = isSettled();
			await replicated.resumeReplica();

			expect(first).toEqual(
				expect.objectContaining({
					constructor: PublishUnknownError,
					reason: "deadline",
				}),
			);
			expect(settledWhilePaused).toBe(false);
			expect(await retry).toBeUndefined();
			expect(
				await replicated.primary.client.xLen(topicStreamKey(new Topic(topic))),
			).toBe(1);
		});

		it("waits for the append-only file on the connection that wrote an emit under confirmation by the disk", async () => {
			const topic = `orders.${random.id()}`;
			const flume = await confirmingInstance(instances, {
				url: replicated.url,
				topic,
				confirm: "disk",
			});

			const commands = await monitored(replicated.primary.client, () =>
				flume.emit(topic, { order: 1 }),
			);

			const written = commands.findIndex(({ args }) => args[0] === "XADD");
			const confirmed = commands.findIndex(
				(entry) => entry.args.slice(0, 3).join(" ") === "WAITAOF 1 0",
			);

			expect(written).toBeGreaterThanOrEqual(0);
			expect(confirmed).toBeGreaterThan(written);
			expect(commands[confirmed]?.connection).toBe(
				commands[written]?.connection,
			);
		});

		it("rejects an emit as unknown when fewer replicas than it asks for confirm it within 5 s", async () => {
			const topic = `orders.${random.id()}`;
			const flume = await confirmingInstance(instances, {
				url: replicated.url,
				topic,
				confirm: { replicas: 2 },
			});

			const startedAt = systemClock.monotonicNow();
			const rejection = await rejectionOf(flume.emit(topic, { order: 1 }));
			const elapsedMs = systemClock.monotonicNow() - startedAt;

			expect(elapsedMs).toBeGreaterThanOrEqual(CONFIRMATION_TIMEOUT_MS);
			expect(elapsedMs).toBeLessThan(
				CONFIRMATION_TIMEOUT_MS + ROUND_TRIP_AND_EMIT_MS,
			);
			expect(rejection).toEqual(
				expect.objectContaining({
					constructor: PublishUnknownError,
					reason: "deadline",
				}),
			);
		});

		describe("when it starts", () => {
			let server: InspectedServer;

			beforeAll(async () => {
				server = await InspectedServer.connect();
			});

			afterAll(() => server.disconnect());

			it("refuses to start under confirmation by the disk on a server without an append-only file", async () => {
				await using _ = await serverConfig(server.client, { appendonly: "no" });
				const broker = brokers.build({
					confirm: "disk",
					probe: new RecordingBrokerProbe(),
				});

				const refusal = await rejectionOf(
					broker.connect(new AbortController().signal),
				);

				expect(refusal).toBeInstanceOf(AppendOnlyFileRequiredError);
			});

			it.each<[RedisConfirmation, string]>([
				[{ replicas: 1 }, "wait"],
				["disk", "waitaof"],
			])(
				"refuses to start under confirmation %p when the server denies its credentials %s",
				async (confirm, command) => {
					await using _ = await serverConfig(server.client, {
						appendonly: "yes",
					});
					await using user = await server.userWithout(command);
					const broker = brokers.build({
						url: user.url,
						confirm,
						probe: new RecordingBrokerProbe(),
					});

					const refusal = await rejectionOf(
						broker.connect(new AbortController().signal),
					);

					expect(refusal).toEqual(
						expect.objectContaining({
							message: expect.stringMatching(/^NOPERM /),
						}),
					);
				},
			);

			it("warns that confirmation is unreachable when fewer replicas are connected than it asks for", async () => {
				const probe = new RecordingBrokerProbe();
				const broker = brokers.build({
					url: replicated.url,
					confirm: { replicas: 2 },
					probe,
				});

				await broker.connect(new AbortController().signal);

				expect({
					connected: broker.connected,
					unreachable: probe.confirmUnreachableCalls,
				}).toEqual({
					connected: true,
					unreachable: [{ replicas: 2, connected: 1 }],
				});
			});

			it("starts silently when as many replicas are connected as it asks for", async () => {
				const probe = new RecordingBrokerProbe();
				const broker = brokers.build({
					url: replicated.url,
					confirm: { replicas: 1 },
					probe,
				});

				await broker.connect(new AbortController().signal);

				expect(probe.confirmUnreachableCalls).toEqual([]);
			});
		});
	});
});
