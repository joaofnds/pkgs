import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	DeadlineExceededError,
	DeliveryMode,
	Flume,
	FlumeStoppedError,
	RollbackFailedError,
	SubscriptionEndedError,
	type SubscriptionHealth,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { chargingAndRefunding } from "../test-support/charging-and-refunding";
import { Deployment } from "../test-support/deployment";
import { nextTurn } from "../test-support/next-turn";
import { registerCharge } from "../test-support/register-charge";
import { rejectionOf } from "../test-support/rejection-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";

describe(Flume, () => {
	const permissionRefused = new Error(
		"NOPERM this user has no permissions to run XGROUP",
	);
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock();
		deployment = new Deployment(server, clock);
		flume = deployment.instance();
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("start", () => {
		describe("when every dial fails", () => {
			it("names the last failure as the cause once its deadline passes", async () => {
				const refused = new Error("connect ECONNREFUSED 127.0.0.1:4222");
				broker.failDialsWith(refused);
				const starting = rejectionOf(flume.start());

				clock.advance(30_000);

				expect(await starting).toEqual(
					anError(DeadlineExceededError, {
						operation: "start",
						deadlineMs: 30_000,
						cause: refused,
					}),
				);
			});
		});

		describe("when the broker never connects", () => {
			beforeEach(() => broker.holdConnects());

			it("rejects at its default deadline of 30 s", async () => {
				const starting = rejectionOf(flume.start());

				clock.advance(30_000);

				expect(await starting).toEqual(
					anError(DeadlineExceededError, {
						operation: "start",
						deadlineMs: 30_000,
					}),
				);
			});

			it("stops dialling the broker at its default deadline", async () => {
				const starting = rejectionOf(flume.start());

				clock.advance(30_000);
				await starting;

				expect(broker.dialling).toBe(false);
			});

			it("keeps its deadline pending until 30 s have passed", async () => {
				const starting = rejectionOf(flume.start());

				clock.advance(29_999);

				expect(await settlesWithinATurn(starting)).toBe(false);
			});

			it("rejects at the deadline set for the call", async () => {
				const starting = rejectionOf(flume.start({ deadlineMs: 5_000 }));

				clock.advance(5_000);

				expect(await starting).toEqual(
					anError(DeadlineExceededError, { deadlineMs: 5_000 }),
				);
			});

			describe("when the caller aborts", () => {
				it("rejects with the caller's reason", async () => {
					const caller = new AbortController();
					const reason = new Error("shutting down");
					const starting = rejectionOf(flume.start({ signal: caller.signal }));

					caller.abort(reason);

					expect(await starting).toBe(reason);
				});

				it("stops dialling the broker", async () => {
					const caller = new AbortController();
					const reason = new Error("shutting down");
					const starting = rejectionOf(flume.start({ signal: caller.signal }));

					caller.abort(reason);
					await starting;

					expect(broker.dialling).toBe(false);
				});
			});

			describe("when stopped", () => {
				it("rejects at once", async () => {
					const starting = rejectionOf(flume.start());

					await flume.stop();

					expect(await starting).toEqual(anError(FlumeStoppedError));
				});

				it("stops dialling the broker", async () => {
					const starting = rejectionOf(flume.start());

					await flume.stop();
					await starting;

					expect(broker.dialling).toBe(false);
				});
			});
		});

		describe("when the broker holds the declaration's replies", () => {
			it("keeps its deadline pending until 30 s have passed", async () => {
				flume.topic("orders");
				broker.holdTopologyCalls();
				const starting = rejectionOf(flume.start());
				await nextTurn();

				clock.advance(29_999);

				expect(await settlesWithinATurn(starting)).toBe(false);
			});

			it("rejects at its deadline", async () => {
				flume.topic("orders");
				broker.holdTopologyCalls();
				const starting = rejectionOf(flume.start());
				await nextTurn();

				clock.advance(30_000);

				expect(await starting).toEqual(
					anError(DeadlineExceededError, {
						operation: "start",
						deadlineMs: 30_000,
					}),
				);
			});

			it("closes the broker at its deadline", async () => {
				flume.topic("orders");
				broker.holdTopologyCalls();
				const starting = rejectionOf(flume.start());
				await nextTurn();

				clock.advance(30_000);
				await starting;

				expect(broker.connected).toBe(false);
			});
		});

		describe("when the broker holds a subscription's consumer preparation", () => {
			const reserves = [
				{ deadlineMs: 1_000, reserveBeginsAtMs: 500 },
				{ deadlineMs: 1_001, reserveBeginsAtMs: 501 },
				{ deadlineMs: 30_000, reserveBeginsAtMs: 29_000 },
			];
			let charge: SubscriptionHealth;

			beforeEach(() => {
				charge = registerCharge(flume);
				broker.holdPrepares((held) => held.name === "charge");
			});

			it.each(reserves)(
				"keeps preparing for $reserveBeginsAtMs ms of a $deadlineMs ms deadline",
				async ({ deadlineMs, reserveBeginsAtMs }) => {
					const starting = rejectionOf(flume.start({ deadlineMs }));
					await nextTurn();

					clock.advance(reserveBeginsAtMs - 1);

					expect(await settlesWithinATurn(starting)).toBe(false);
				},
			);

			it.each(reserves)(
				"rejects with its deadline at the start of the rollback reserve of a $deadlineMs ms deadline",
				async ({ deadlineMs, reserveBeginsAtMs }) => {
					const starting = rejectionOf(flume.start({ deadlineMs }));
					await nextTurn();

					clock.advance(reserveBeginsAtMs);

					expect(await starting).toEqual(
						anError(DeadlineExceededError, { operation: "start", deadlineMs }),
					);
				},
			);

			it("leaves the subscription stopped once its rollback reserve begins", async () => {
				const starting = rejectionOf(flume.start({ deadlineMs: 1_000 }));
				await nextTurn();

				clock.advance(500);
				await starting;

				expect(charge.state).toEqual({ status: "stopped" });
			});

			it("closes the broker once its rollback reserve begins", async () => {
				const starting = rejectionOf(flume.start({ deadlineMs: 1_000 }));
				await nextTurn();

				clock.advance(500);
				await starting;

				expect(broker.connected).toBe(false);
			});

			describe("when stopped", () => {
				it("ends the start as stopped", async () => {
					const starting = rejectionOf(flume.start());
					await nextTurn();

					await flume.stop();

					expect(await starting).toEqual(anError(FlumeStoppedError));
				});

				it("closes the broker", async () => {
					const starting = rejectionOf(flume.start());
					await nextTurn();

					await flume.stop();
					await starting;

					expect(broker.connected).toBe(false);
				});
			});
		});

		describe("when its rollback reserve begins with a broadcast consumer prepared", () => {
			let starting: Promise<unknown>;

			beforeEach(async () => {
				flume.topic("orders");
				subscribeToOrders(flume, "notify", {
					delivery: DeliveryMode.Broadcast,
				});
				subscribeToOrders(flume, "charge");
				broker.holdPrepares((held) => held.name === "charge");
				starting = rejectionOf(flume.start({ deadlineMs: 5_000 }));
				await nextTurn();
			});

			it("rejects with its deadline", async () => {
				clock.advance(4_000);

				expect(await starting).toEqual(
					anError(DeadlineExceededError, {
						operation: "start",
						deadlineMs: 5_000,
					}),
				);
			});

			it("deletes the prepared consumer's position before it closes the broker", async () => {
				clock.advance(4_000);
				await starting;

				expect(server.state.instancePositions(new Topic("orders"), 0)).toEqual(
					[],
				);
			});
		});

		describe("when its rollback waits on a consumer stop that never answers", () => {
			let rollingBack: FakeBroker;
			let starting: Promise<unknown>;

			beforeEach(async () => {
				const failed = chargingAndRefunding(deployment);

				rollingBack = server.broker(failed.instanceId);
				rollingBack.failPrepares(
					(sub) => sub.name === "refund",
					permissionRefused,
				);
				rollingBack.holdConsumerStops();
				starting = rejectionOf(failed.start({ deadlineMs: 5_000 }));
				await nextTurn();
			});

			afterEach(async () => {
				clock.advance(5_000);
				await starting;
			});

			it("keeps waiting on the rollback until its deadline", async () => {
				clock.advance(4_999);

				expect(await settlesWithinATurn(starting)).toBe(false);
			});

			it("rejects at its deadline, naming the failure and the rollback it left", async () => {
				clock.advance(5_000);

				expect(await starting).toEqual(
					anError(RollbackFailedError, {
						failure: anError(SubscriptionEndedError, {
							subscription: "refund",
							cause: permissionRefused,
						}),
						rollback: anError(DeadlineExceededError, {
							operation: "start",
							deadlineMs: 5_000,
						}),
					}),
				);
			});

			it("closes the broker at its deadline", async () => {
				clock.advance(5_000);
				await starting;

				expect(rollingBack.connected).toBe(false);
			});
		});

		describe("when its caller aborts while a consumer stop never answers", () => {
			const cancelled = new Error("deploy cancelled");
			let abandoned: FakeBroker;
			let starting: Promise<unknown>;

			beforeEach(async () => {
				const caller = new AbortController();
				const failed = chargingAndRefunding(deployment);

				abandoned = server.broker(failed.instanceId);
				abandoned.holdPrepares((sub) => sub.name === "refund");
				abandoned.holdConsumerStops();
				starting = rejectionOf(
					failed.start({ deadlineMs: 5_000, signal: caller.signal }),
				);
				await nextTurn();
				caller.abort(cancelled);
			});

			afterEach(async () => {
				clock.advance(5_000);
				await starting;
			});

			it("keeps the broker open for the rollback until its deadline", async () => {
				clock.advance(4_999);

				expect([
					await settlesWithinATurn(starting),
					abandoned.connected,
				]).toEqual([false, true]);
			});

			it("rejects at its deadline, naming the abort and the rollback it left", async () => {
				clock.advance(5_000);

				expect(await starting).toEqual(
					anError(RollbackFailedError, {
						failure: cancelled,
						rollback: anError(DeadlineExceededError, {
							operation: "start",
							deadlineMs: 5_000,
						}),
					}),
				);
			});
		});

		describe("when a stop overtakes its rollback", () => {
			let overtaken: FakeBroker;
			let starting: Promise<unknown>;
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				const failed = chargingAndRefunding(deployment, {
					stopDeadlineMs: 10_000,
				});

				overtaken = server.broker(failed.instanceId);
				overtaken.failPrepares(
					(sub) => sub.name === "refund",
					permissionRefused,
				);
				overtaken.holdConsumerStops();
				starting = rejectionOf(failed.start({ deadlineMs: 5_000 }));
				await nextTurn();
				stopping = rejectionOf(failed.stop());
			});

			afterEach(async () => {
				clock.advance(10_000);
				await Promise.all([starting, stopping]);
			});

			it("keeps the start rolling back until its deadline", async () => {
				clock.advance(4_999);

				expect(await settlesWithinATurn(starting)).toBe(false);
			});

			it("keeps the broker open until the stop's deadline", async () => {
				clock.advance(5_000);
				await starting;

				clock.advance(4_999);

				expect([
					await settlesWithinATurn(stopping),
					overtaken.connected,
				]).toEqual([false, true]);
			});

			it("closes the broker at the stop's deadline", async () => {
				clock.advance(5_000);
				await starting;

				clock.advance(5_000);
				await stopping;

				expect(overtaken.connected).toBe(false);
			});

			describe("when the start rejects at its deadline", () => {
				it("leaves the broker open", async () => {
					clock.advance(5_000);
					await starting;

					expect(overtaken.connected).toBe(true);
				});
			});
		});

		describe("when stopped before it finishes", () => {
			it("ends the start as stopped", async () => {
				const starting = rejectionOf(flume.start());

				await flume.stop();

				expect(await starting).toEqual(anError(FlumeStoppedError));
			});
		});
	});
});
