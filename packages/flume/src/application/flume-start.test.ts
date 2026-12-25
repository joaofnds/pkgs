import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_PARKING_AGE_MS } from "../domain/subscription";
import {
	Flume,
	FlumeAlreadyStartedError,
	FlumeStoppedError,
	InvalidFlumeConfigurationError,
	RegistrationClosedError,
	Retention,
	RollbackFailedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { chargeEntry } from "../test-support/charge-entry";
import { Deployment } from "../test-support/deployment";
import { registerCharge } from "../test-support/register-charge";
import { rejectionOf } from "../test-support/rejection-of";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const defaultDeadlineMs = 30_000;
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock(startedAt);
		deployment = new Deployment(server, clock);
		flume = deployment.instance();
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("start", () => {
		it("connects the broker", async () => {
			await flume.start();

			expect(broker.connected).toBe(true);
		});

		it("writes each declared topic's record entry at the server time", async () => {
			flume.topic("orders", {
				retention: Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
			});

			await flume.start();

			expect(server.state.topicEntry("orders")).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: startedAt.getTime(),
				state: "active",
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: 3_600_000,
					deduplicationWindowMs: 120_000,
				},
			});
		});

		it("writes each registered subscription's record entry", async () => {
			registerCharge(flume);

			await flume.start();

			expect(chargeEntry(server)).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: startedAt.getTime(),
				state: "active",
				settings: {
					delivery: "competing",
					leaseMs: 30_000,
					maxAttempts: 5,
					parkingAgeMs: DEFAULT_PARKING_AGE_MS,
				},
			});
		});

		it("writes a subscription's declared lease to its record entry", async () => {
			registerCharge(flume, { leaseMs: 5_000 });

			await flume.start();

			expect(chargeEntry(server)).toMatchObject({
				settings: { leaseMs: 5_000 },
			});
		});

		it("writes a subscription's declared parking age to its record entry", async () => {
			registerCharge(flume, {
				parkingAgeMs: 3_600_000,
			});

			await flume.start();

			expect(chargeEntry(server)).toMatchObject({
				settings: { parkingAgeMs: 3_600_000 },
			});
		});

		it("declares a topic with no retention as untilAcknowledged for 7 days", async () => {
			flume.topic("orders");

			await flume.start();

			expect(server.state.topicEntry("orders")).toMatchObject({
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: 604_800_000,
					deduplicationWindowMs: 120_000,
				},
			});
		});

		it("leaves only its entry re-read pending once it starts", async () => {
			await flume.start();

			expect(clock.pendingTimers).toBe(1);
		});

		describe("when the declaration fails", () => {
			const refused = new Error("declaration refused");

			beforeEach(() => {
				flume.topic("orders");
				broker.failTopologyCallsWith(refused);
			});

			it("rejects with the broker's error", async () => {
				const rejection = await rejectionOf(flume.start());

				expect(rejection).toBe(refused);
			});

			it("closes the broker", async () => {
				await rejectionOf(flume.start());

				expect(broker.connected).toBe(false);
			});

			it("ends the instance and its subscriptions as stopped", async () => {
				const charge = subscribeToOrders(flume, "charge");

				await rejectionOf(flume.start());

				expect([await flume.ended, await charge.terminal]).toEqual([
					{ status: "stopped", cleanupErrors: [] },
					{ ...charge.identity, status: "stopped" },
				]);
			});

			it("refuses a later start", async () => {
				await rejectionOf(flume.start());

				expect(await rejectionOf(flume.start())).toEqual(
					anError(FlumeAlreadyStartedError),
				);
			});

			describe("when closing the broker fails too", () => {
				const closing = new Error("close failed");
				let restoreCloses: () => void;

				beforeEach(() => {
					restoreCloses = broker.failClosesWith(closing);
				});

				afterEach(() => restoreCloses());

				it("rejects naming both errors", async () => {
					expect(await rejectionOf(flume.start())).toEqual(
						anError(RollbackFailedError, {
							failure: refused,
							rollback: closing,
						}),
					);
				});
			});

			describe("when the close is still going at the deadline", () => {
				let starting: Promise<unknown>;

				beforeEach(async () => {
					broker.holdCloses();
					starting = rejectionOf(flume.start());
					await broker.untilCloseHeld();

					clock.advance(defaultDeadlineMs);
				});

				it("rejects with the broker's error", async () => {
					expect(await starting).toBe(refused);
				});

				it("ends the close", async () => {
					await starting;

					expect(broker.closing).toBe(false);
				});
			});
		});

		describe("when the server's time cannot be read", () => {
			const unread = new Error("no time");

			beforeEach(() => broker.failTimeReadsWith(unread));

			it("rejects a start that has a subscription to run", async () => {
				registerCharge(flume);

				expect(await rejectionOf(flume.start())).toBe(unread);
			});

			it("starts an instance that has none to run", async () => {
				flume.topic("orders");

				await flume.start();

				expect(broker.connected).toBe(true);
			});
		});

		describe("when its options are invalid", () => {
			it.each([0, -1, 1.5, Number.NaN, 2 ** 31])(
				"refuses a deadline of %p",
				async (deadlineMs) => {
					expect(await rejectionOf(flume.start({ deadlineMs }))).toEqual(
						anError(InvalidFlumeConfigurationError, {
							field: "start.deadlineMs",
						}),
					);
				},
			);

			it("still starts afterwards", async () => {
				await rejectionOf(flume.start({ deadlineMs: 0 }));

				await flume.start();

				expect(broker.connected).toBe(true);
			});
		});

		describe("when it refuses a start after a stop", () => {
			it("leaves the broker unconnected", async () => {
				await flume.stop();

				await rejectionOf(flume.start());

				expect(broker.connected).toBe(false);
			});
		});

		describe("when it has started", () => {
			it("refuses a second start", async () => {
				await flume.start();

				expect(await rejectionOf(flume.start())).toEqual(
					anError(FlumeAlreadyStartedError),
				);
			});

			it("refuses a topic declared after", async () => {
				await flume.start();

				expect(() => flume.topic("order.shipped")).toThrow(
					RegistrationClosedError,
				);
			});

			it("refuses a subscription registered after", async () => {
				await flume.start();

				expect(() =>
					flume.on(
						{ topic: "order.shipped", subscription: "notify" },
						new RecordingHandler(),
					),
				).toThrow(RegistrationClosedError);
			});
		});

		describe("when it has stopped", () => {
			it("refuses a start", async () => {
				await flume.stop();

				const starting = await rejectionOf(flume.start());

				expect(starting).toEqual(anError(FlumeStoppedError));
			});

			it("refuses every later start as stopped", async () => {
				await flume.stop();
				await rejectionOf(flume.start());

				const starting = await rejectionOf(flume.start());

				expect(starting).toEqual(anError(FlumeStoppedError));
			});
		});

		describe("when it has stopped without a start", () => {
			it.each([
				["topic", (flume: Flume) => flume.topic("order.shipped")],
				[
					"subscription",
					(flume: Flume) =>
						flume.on(
							{ topic: "order.shipped", subscription: "notify" },
							new RecordingHandler(),
						),
				],
			])("refuses a %s registered after", async (_, register) => {
				await flume.stop();

				expect(() => register(flume)).toThrow(RegistrationClosedError);
			});
		});
	});
});
