import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeadlineExceededError,
	Flume,
	PermanentFailure,
	Retention,
	TopologyReadRefusedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { advanceInSteps } from "../test-support/clock-steps";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/next-turn";
import { RejectingHandler } from "../test-support/rejecting-handler";
import { rejectionOf } from "../test-support/rejection-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let probe: FakeProbe;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock();
		deployment = new Deployment(server, clock);
		probe = new FakeProbe();
		flume = deployment.instance({
			probe,
		});
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("sweep", () => {
		const maxAgeMs = 60_000;
		const firstSweepMs = 4_800;
		const sweepsPastMaxAge = 14;
		const firstSweepOfDefaultAgeMs = 48_000;
		const refused = new TopologyReadRefusedError("disconnected");

		it("reports in its status what a sweep removed before a subscription received it, by cause and bound", async () => {
			flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
			await flume.start();
			await flume.emit("orders", "one");
			const late = deployment.instance({ namespace: "audit" });
			late.on(
				{ topic: "orders", subscription: "record" },
				new RecordingHandler(),
				{
					from: "retained",
				},
			);
			await late.declare();

			await advanceInSteps(clock, {
				steps: sweepsPastMaxAge,
				stepMs: firstSweepMs,
			});

			expect(flume.status().gaps).toEqual([
				{
					topic: "orders",
					namespace: "audit",
					subscription: "record",
					neverDelivered: { count: 1, bound: "exact" },
					removedWhilePending: { count: 0, bound: "exact" },
					unknown: { count: 0, bound: "unknown" },
					parkedExpired: { count: 0, bound: "exact" },
					parkedUnknown: { count: 0, bound: "unknown" },
				},
			]);
		});

		it("reports in its status the backlog the broker last read for each subscription", async () => {
			flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
			await flume.start();
			const idle = deployment.instance({ namespace: "audit" });
			idle.on(
				{ topic: "orders", subscription: "record" },
				new RecordingHandler(),
			);
			await idle.declare();
			await flume.emit("orders", "one");
			await flume.emit("orders", "two");

			await advanceInSteps(clock, { steps: 2, stepMs: firstSweepMs });

			expect(flume.status().backlog).toEqual([
				{
					topic: "orders",
					namespace: "audit",
					subscription: "record",
					lag: 2,
					parked: 0,
				},
			]);
		});

		it("reports each count a sweep adds to a subscription's gap totals through the probe", async () => {
			flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
			await flume.start();
			await flume.emit("orders", "one");
			const late = deployment.instance({ namespace: "audit" });
			late.on(
				{ topic: "orders", subscription: "record" },
				new RecordingHandler(),
				{
					from: "retained",
				},
			);
			await late.declare();

			await advanceInSteps(clock, {
				steps: sweepsPastMaxAge,
				stepMs: firstSweepMs,
			});

			expect(probe.gapCalls).toEqual([
				{
					topic: "orders",
					namespace: "audit",
					subscription: "record",
					cause: "never-delivered",
					count: 1,
					bound: "exact",
				},
			]);
		});

		it("sweeps the topic of a subscription it only consumes", async () => {
			flume.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			await deployment.startedOwnerOf("orders");
			await flume.start();
			broker.failSweepsWith(refused);

			await elapse(clock, firstSweepOfDefaultAgeMs);

			expect(probe.sweepFailedCalls.map(({ topic }) => topic.name)).toEqual([
				"orders",
			]);
		});

		describe("when a parked message passes its subscription's parking age", () => {
			const minuteMs = 60_000;
			const minutesInParkingAge = 60;

			beforeEach(async () => {
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RejectingHandler(new PermanentFailure("the card is declined")),
					{ parkingAgeMs: minutesInParkingAge * minuteMs },
				);
				await flume.start();
				await flume.emit("orders", "one", { id: "one" });
				await broker.idle();
			});

			it("removes it from the subscription's parked messages", async () => {
				await advanceInSteps(clock, {
					steps: minutesInParkingAge + 2,
					stepMs: minuteMs,
				});

				expect(
					await flume.parked(
						{ topic: "orders", subscription: "charge" },
						{ limit: 100 },
					),
				).toEqual([]);
			});

			it("keeps it until its parking age has passed", async () => {
				await advanceInSteps(clock, {
					steps: minutesInParkingAge - 1,
					stepMs: minuteMs,
				});

				expect(
					await flume.parked(
						{ topic: "orders", subscription: "charge" },
						{ limit: 100 },
					),
				).toHaveLength(1);
			});

			it("counts it as parked in the subscription's backlog while it keeps it", async () => {
				await advanceInSteps(clock, {
					steps: minutesInParkingAge - 1,
					stepMs: minuteMs,
				});

				expect(flume.status().backlog).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						lag: 0,
						parked: 1,
					},
				]);
			});

			it("no longer counts it as parked once its parking age has passed", async () => {
				await advanceInSteps(clock, {
					steps: minutesInParkingAge + 2,
					stepMs: minuteMs,
				});

				expect(flume.status().backlog).toEqual([
					expect.objectContaining({ subscription: "charge", parked: 0 }),
				]);
			});

			it("reports it in the subscription's status and through the probe", async () => {
				await advanceInSteps(clock, {
					steps: minutesInParkingAge + 2,
					stepMs: minuteMs,
				});

				expect({
					gaps: flume.status().gaps,
					expired: probe.parkedExpiredCalls,
				}).toEqual({
					gaps: [
						{
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							neverDelivered: { count: 0, bound: "exact" },
							removedWhilePending: { count: 0, bound: "exact" },
							unknown: { count: 0, bound: "unknown" },
							parkedExpired: { count: 1, bound: "exact" },
							parkedUnknown: { count: 0, bound: "unknown" },
						},
					],
					expired: [
						{
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							count: 1,
							bound: "exact",
						},
					],
				});
			});
		});

		describe("when a sweep fails", () => {
			it("reports the failure for the topic", async () => {
				flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
				await flume.start();
				broker.failSweepsWith(refused);

				await elapse(clock, firstSweepMs);

				expect(probe.sweepFailedCalls).toEqual([
					{
						topic: { name: "orders" },
						error: expect.objectContaining({ name: refused.name }),
					},
				]);
			});
		});

		describe("when stopped", () => {
			it("sweeps no more", async () => {
				flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
				await flume.start();

				await flume.stop();
				await elapse(clock, firstSweepMs);

				expect(broker.sweeps).toBe(0);
			});

			it("closes the broker only once a sweep in progress ends", async () => {
				flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
				await flume.start();
				const release = broker.holdSweeps();
				await elapse(clock, firstSweepMs);

				const stopped = flume.stop();
				await nextTurn();
				const connectedWhileSweeping = broker.connected;
				release();
				await stopped;

				expect({ connectedWhileSweeping, connected: broker.connected }).toEqual(
					{
						connectedWhileSweeping: true,
						connected: false,
					},
				);
			});

			describe("when a sweep is in flight at the stop", () => {
				let stopping: Promise<unknown>;
				let release: () => void;

				beforeEach(async () => {
					flume.topic("orders", {
						retention: Retention.window({ maxAgeMs }),
					});
					await flume.start();
					release = broker.holdSweeps();
					await elapse(clock, firstSweepMs);

					stopping = rejectionOf(flume.stop());
					await nextTurn();
				});

				afterEach(async () => {
					clock.advance(30_000);
					await stopping;
					release();
				});

				it("waits for the sweep", async () => {
					clock.advance(29_999);

					expect(await settlesWithinATurn(stopping)).toBe(false);
				});

				it("rejects at the deadline, leaving the sweep", async () => {
					clock.advance(30_000);

					expect(await stopping).toEqual(
						anError(DeadlineExceededError, {
							operation: "stop",
							deadlineMs: 30_000,
						}),
					);
				});

				it("closes the broker", async () => {
					clock.advance(30_000);

					await stopping;

					expect(broker.connected).toBe(false);
				});
			});
		});
	});
});
