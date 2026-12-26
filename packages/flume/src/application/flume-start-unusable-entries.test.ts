import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	Flume,
	InvalidRecordEntryError,
	Topic,
	UnsupportedRecordVersionError,
} from "../index";
import { anError } from "../test-support/an-error";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { registerCharge } from "../test-support/register-charge";
import { retireSubscription } from "../test-support/retire-subscription";
import { retireTopic } from "../test-support/retire-topic";
import { rewrittenEntry } from "../test-support/rewritten-entry";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { subscriptionAddress } from "../test-support/subscription-address";
import { topicAddress } from "../test-support/topic-address";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";

describe(Flume, () => {
	let server: FakeServer;
	let clock: FakeClock;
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
	});

	afterEach(() => deployment.stop());

	describe("start", () => {
		describe("when an entry an earlier instance declared is retired", () => {
			const retired = { status: "terminal", reason: "retired" } as const;

			it("ends a subscription whose entry is retired as retired", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				retireSubscription(server, "charge");
				const charge = registerCharge(flume);

				await flume.start();

				expect(charge.state).toEqual(retired);
			});

			it("creates no position for a retired subscription", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				retireSubscription(server, "charge");
				server.state.deletePosition(ordersSubscription("charge"));
				registerCharge(flume);

				await flume.start();

				expect(
					server.state.inspectPosition(ordersSubscription("charge")),
				).toEqual({
					kind: "absent",
					lost: ["messages"],
				});
			});

			it("starts the subscriptions whose entries are active", async () => {
				await deployment.startedAndStopped(ordersWith(["charge", "audit"]));
				retireSubscription(server, "charge");
				registerCharge(flume);
				const audit = subscribeToOrders(flume, "audit");

				await flume.start();

				expect(audit.state).toEqual({ status: "running" });
			});

			it("ends every subscription of a retired topic as retired", async () => {
				await deployment.startedAndStopped(ordersWith(["charge", "audit"]));
				retireTopic(server, "orders");
				const charge = registerCharge(flume);
				const audit = subscribeToOrders(flume, "audit");

				await flume.start();

				expect([charge.state, audit.state]).toEqual([retired, retired]);
			});

			it("creates no stream for a retired topic", async () => {
				await deployment.startedAndStopped(ordersWith([]));
				retireTopic(server, "orders");
				server.state.deleteTopic(new Topic("orders"));
				flume.topic("orders");

				await flume.start();

				expect(server.state.inspectTopic(new Topic("orders"))).toEqual({
					kind: "absent",
				});
			});

			it("ends a subscription on a retired topic another namespace declared as retired", async () => {
				await deployment.startedOwnerOf("orders");
				retireTopic(server, "orders");
				const charge = subscribeToOrders(flume, "charge");

				await flume.start();

				expect(charge.state).toEqual(retired);
			});

			describe("when another instance retires it while this one runs", () => {
				it("ends the retired subscription as retired at the next periodic re-read", async () => {
					const charge = registerCharge(flume);
					const audit = subscribeToOrders(flume, "audit");
					await flume.start();
					retireSubscription(server, "charge");

					await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

					expect([charge.state, audit.state]).toEqual([
						retired,
						{ status: "running" },
					]);
				});

				it("reports the end once, however many re-reads follow", async () => {
					registerCharge(flume);
					await flume.start();
					retireSubscription(server, "charge");
					await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

					await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

					expect(probe.subscriptionEndedCalls).toHaveLength(1);
				});

				it("adds no gap for the subscription it retires", async () => {
					registerCharge(flume);
					await flume.start();
					retireSubscription(server, "charge");

					await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

					expect({
						gaps: probe.gapCalls,
						unknown: flume.status().gaps.map((gaps) => gaps.unknown.count),
					}).toEqual({ gaps: [], unknown: [] });
				});

				it("ends every subscription of a retired topic as retired at the next periodic re-read", async () => {
					const charge = registerCharge(flume);
					const audit = subscribeToOrders(flume, "audit");
					await flume.start();
					retireTopic(server, "orders");

					await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

					expect([charge.state, audit.state]).toEqual([retired, retired]);
				});

				it("ends a subscription on a topic another namespace declared once that topic is retired", async () => {
					await deployment.startedOwnerOf("orders");
					const charge = subscribeToOrders(flume, "charge");
					await flume.start();
					retireTopic(server, "orders");

					await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

					expect(charge.state).toEqual(retired);
				});
			});
		});

		describe("when an entry an earlier instance declared cannot be acted on", () => {
			const unsupported = {
				status: "terminal",
				reason: "unsupported-record-version",
				cause: new UnsupportedRecordVersionError(2),
			} as const;

			it("ends a subscription whose entry holds a value outside its bounds as an invalid record", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				rewrittenEntry(server, subscriptionAddress("charge"), {
					settings: { maxAttempts: 21 },
				});
				const charge = registerCharge(flume);

				await flume.start();

				expect(charge.state).toEqual({
					status: "terminal",
					reason: "invalid-record",
					cause: anError(InvalidRecordEntryError, { field: "settings" }),
				});
			});

			it("ends a subscription whose entry is of a version it does not support as unsupported", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				rewrittenEntry(server, subscriptionAddress("charge"), { version: 2 });
				const charge = registerCharge(flume);

				await flume.start();

				expect(charge.state).toEqual(unsupported);
			});

			it("ends every subscription of a topic whose entry is invalid as an invalid record", async () => {
				await deployment.startedAndStopped(ordersWith(["charge", "audit"]));
				rewrittenEntry(server, topicAddress("orders"), {
					settings: { maxAgeMs: 1 },
				});
				const charge = registerCharge(flume);
				const audit = subscribeToOrders(flume, "audit");
				const invalid = {
					status: "terminal",
					reason: "invalid-record",
					cause: anError(InvalidRecordEntryError, { field: "settings" }),
				} as const;

				await flume.start();

				expect([charge.state, audit.state]).toEqual([invalid, invalid]);
			});

			it("ends a subscription on a topic another namespace declared at a version it does not support as unsupported", async () => {
				await deployment.startedOwnerOf("orders");
				rewrittenEntry(server, topicAddress("orders"), { version: 2 });
				const charge = subscribeToOrders(flume, "charge");

				await flume.start();

				expect(charge.state).toEqual(unsupported);
			});

			it("starts the subscriptions whose entries it can read", async () => {
				await deployment.startedAndStopped(ordersWith(["charge", "audit"]));
				rewrittenEntry(server, subscriptionAddress("charge"), { version: 2 });
				registerCharge(flume);
				const audit = subscribeToOrders(flume, "audit");

				await flume.start();

				expect(audit.state).toEqual({ status: "running" });
			});

			it("leaves each entry as it was stored", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				const topic = rewrittenEntry(server, topicAddress("orders"), {
					version: 2,
				});
				const charge = rewrittenEntry(server, subscriptionAddress("charge"), {
					settings: { leaseMs: 1 },
				});
				registerCharge(flume);

				await flume.start();

				expect([
					server.state.readEntry(topicAddress("orders")),
					server.state.readEntry(subscriptionAddress("charge")),
				]).toEqual([
					{ kind: "present", bytes: topic },
					{ kind: "present", bytes: charge },
				]);
			});
		});
	});
});
