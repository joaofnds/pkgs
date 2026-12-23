import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	Flume,
	InvalidDeclarationError,
	Retention,
	type SubscriptionHealth,
	TopologyReadRefusedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { auditOwner } from "../test-support/audit-owner";
import { billingSubscription } from "../test-support/billing-subscription";
import { chargeEntry } from "../test-support/charge-entry";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { observedFailure } from "../test-support/observed-failure";
import { ordersSubscription } from "../test-support/orders-subscription";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";

describe(Flume, () => {
	const SHORTEST_REREAD_MS = 48_000;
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

	describe("start", () => {
		describe("when no namespace has declared a subscription's topic", () => {
			it("resolves with the subscription waiting in starting", async () => {
				const health = flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await flume.start();

				expect(health.state).toEqual({ status: "starting" });
			});

			it("creates neither the subscription's position nor its entry", async () => {
				const handler = new RecordingHandler();
				flume.on({ topic: "orders", subscription: "charge" }, handler);

				await flume.start();

				expect([
					server.inspectPosition(ordersSubscription("charge")).kind,
					chargeEntry(server),
				]).toEqual(["absent", undefined]);
			});

			it("starts the subscription once the owner declares the topic and a period passes", async () => {
				const handler = new RecordingHandler();
				const health = flume.on(
					{ topic: "orders", subscription: "charge" },
					handler,
				);
				await flume.start();
				await deployment.startedOwnerOf("orders");

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect([
					health.state,
					broker.isConsuming(ordersSubscription("charge")),
				]).toEqual([{ status: "running" }, true]);
			});

			it("leaves the subscription waiting until its re-read is due", async () => {
				const handler = new RecordingHandler();
				const health = flume.on(
					{ topic: "orders", subscription: "charge" },
					handler,
				);
				await flume.start();
				await deployment.startedOwnerOf("orders");

				await elapse(clock, SHORTEST_REREAD_MS - 1);

				expect(health.state).toEqual({ status: "starting" });
			});

			it("re-reads the topic's entry every period until the owner declares it", async () => {
				const health = flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await flume.start();
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
				await deployment.startedOwnerOf("orders");

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(health.state).toEqual({ status: "running" });
			});

			it("leaves no re-read pending once stopped", async () => {
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await flume.start();

				await flume.stop();

				expect(clock.pendingTimers).toBe(0);
			});

			describe("when a re-read of the waiting subscription fails", () => {
				it("reports the subscription, its topic and the broker's error", async () => {
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);
					await flume.start();
					broker.failEntryReadsWith(new Error("connection reset"), {
						topic: "orders",
					});

					await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

					expect(probe.topologyRereadFailures).toEqual([
						{
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							cause: observedFailure({
								name: "Error",
								message: "connection reset",
							}),
						},
						{
							topic: "orders",
							cause: observedFailure({
								name: "Error",
								message: "connection reset",
							}),
						},
					]);
				});

				it("keeps the subscription waiting", async () => {
					const health = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);
					await flume.start();
					broker.failEntryReadsWith(new Error("connection reset"), {
						topic: "orders",
					});

					await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

					expect(health.state).toEqual({ status: "starting" });
				});
			});

			describe("when the server's time cannot be read once the topic is declared", () => {
				let health: SubscriptionHealth;

				beforeEach(async () => {
					health = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);
					await flume.start();
					await deployment.startedOwnerOf("orders");
					broker.failTimeReadsWith(new Error("connection reset"));

					await elapse(clock, SHORTEST_REREAD_MS);
				});

				it("reports the subscription and the broker's error", () => {
					expect(probe.topologyRereadFailures).toEqual([
						{
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							cause: observedFailure({
								name: "Error",
								message: "connection reset",
							}),
						},
					]);
				});

				it("starts the subscription at the next re-read", async () => {
					broker.restoreTimeReads();

					await elapse(clock, SHORTEST_REREAD_MS);

					expect(health.state).toEqual({ status: "running" });
				});
			});

			describe("when the broker refuses a re-read of the waiting subscription for permission", () => {
				const refusal = new TopologyReadRefusedError(
					"permission",
					new Error("NOPERM"),
				);
				let health: SubscriptionHealth;

				beforeEach(async () => {
					health = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);
					await flume.start();
					broker.failEntryReadsWith(refusal, { topic: "orders" });

					await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
				});

				it("ends the subscription with reason refused and the refusal", () => {
					expect(health.state).toEqual({
						status: "terminal",
						reason: "refused",
						cause: refusal,
					});
				});

				it("reports no re-read failure for the refusal", () => {
					expect(probe.topologyRereadFailures).toEqual([]);
				});
			});
		});

		describe("when another namespace has declared a subscription's topic", () => {
			beforeEach(() => deployment.startedOwnerOf("orders"));

			it("starts the subscription", async () => {
				const handler = new RecordingHandler();
				flume.on({ topic: "orders", subscription: "charge" }, handler);

				await flume.start();

				expect(broker.isConsuming(ordersSubscription("charge"))).toBe(true);
			});
		});

		describe("when a subscription starts from what its topic retains", () => {
			const window = Retention.window({ maxAgeMs: 3_600_000 });
			const archive = billingSubscription({
				topic: "audit",
				name: "archive",
				handler: new RecordingHandler(),
			});

			it("handles what a window topic held before the subscription's first declaration", async () => {
				await auditOwner(deployment, window, ["one", "two"]);
				const handler = new RecordingHandler();
				flume.on({ topic: "audit", subscription: "archive" }, handler, {
					from: "retained",
				});

				await flume.start();
				await broker.idle();

				expect(handler.payloads()).toEqual(["one", "two"]);
			});

			describe("when the topic's record holds untilAcknowledged", () => {
				it("refuses the start naming from", async () => {
					await auditOwner(deployment, Retention.DEFAULT);
					flume.on(
						{ topic: "audit", subscription: "archive" },
						new RecordingHandler(),
						{
							from: "retained",
						},
					);

					expect(await rejectionOf(flume.start())).toEqual(
						anError(InvalidDeclarationError, { field: "from" }),
					);
				});

				it("creates no position for the subscription", async () => {
					await auditOwner(deployment, Retention.DEFAULT);
					flume.on(
						{ topic: "audit", subscription: "archive" },
						new RecordingHandler(),
						{
							from: "retained",
						},
					);

					await rejectionOf(flume.start());

					expect(server.inspectPosition(archive)).toEqual({
						kind: "absent",
						lost: ["messages"],
					});
				});

				it("refuses the start though the instance declares the topic as a window", async () => {
					await deployment.declared((earlier) => earlier.topic("audit"));
					flume.topic("audit", { retention: window });
					flume.on(
						{ topic: "audit", subscription: "archive" },
						new RecordingHandler(),
						{
							from: "retained",
						},
					);

					expect(await rejectionOf(flume.start())).toEqual(
						anError(InvalidDeclarationError, { field: "from" }),
					);
				});

				describe("when the owner declares the topic after the start", () => {
					it("ends the subscription as refused naming from", async () => {
						const archiving = flume.on(
							{ topic: "audit", subscription: "archive" },
							new RecordingHandler(),
							{ from: "retained" },
						);
						await flume.start();
						await auditOwner(deployment, Retention.DEFAULT);

						await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

						expect(archiving.state).toEqual({
							status: "terminal",
							reason: "refused",
							cause: anError(InvalidDeclarationError, { field: "from" }),
						});
					});

					it("starts a subscription waiting on another topic", async () => {
						flume.on(
							{ topic: "audit", subscription: "archive" },
							new RecordingHandler(),
							{
								from: "retained",
							},
						);
						const charging = flume.on(
							{ topic: "orders", subscription: "charge" },
							new RecordingHandler(),
						);
						await flume.start();
						await auditOwner(deployment, Retention.DEFAULT);
						await deployment.startedOwnerOf("orders");

						await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

						expect(charging.state).toEqual({ status: "running" });
					});
				});
			});

			describe("when the subscription was declared before", () => {
				it("recreates its position at new events", async () => {
					const owner = await auditOwner(deployment, window);
					const earlier = deployment.instance();
					earlier.on(
						{ topic: "audit", subscription: "archive" },
						new RecordingHandler(),
					);
					await earlier.declare();
					server.deletePosition(archive);
					await owner.emit("audit", "before");
					flume.on(
						{ topic: "audit", subscription: "archive" },
						new RecordingHandler(),
						{
							from: "retained",
						},
					);
					await flume.declare({
						recreate: [{ topic: "audit", subscription: "archive" }],
					});
					const later = deployment.instance();
					const handler = new RecordingHandler();
					later.on({ topic: "audit", subscription: "archive" }, handler, {
						from: "retained",
					});
					await later.start();

					await owner.emit("audit", "after");
					await server.broker(later.instanceId).idle();

					expect(handler.payloads()).toEqual(["after"]);
				});
			});
		});
	});
});
