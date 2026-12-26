import { DeliveryMode, Retention } from "@joaofnds/flume";
import { PositionResource, RetryPolicy } from "@joaofnds/flume/adapter";
import {
	DECLARATION_REREAD_PERIOD_MS,
	DEFAULT_MAX_ATTEMPTS,
	DEFAULT_RETENTION_AGE_MS,
} from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { NAMESPACE } from "../drivers/case-names";
import { HOUR_MS } from "../hour";
import { ending } from "../readings/ending";
import { outcomeOf } from "../readings/outcome-of";
import { ownerOf } from "../readings/owner-of";
import { ownershipOf } from "../readings/ownership-of";
import { allowingAttempts } from "../setups/allowing-attempts";
import { createdRecord } from "../setups/created-record";
import { declared } from "../setups/declared";
import { emitNumbered } from "../setups/emit-numbered";
import { startedOwner } from "../setups/started-owner";
import { startedProducer } from "../setups/started-producer";

const DAY_MS = 24 * HOUR_MS;
const OTHER_WRITERS_LEASE_MS = 5_000;

export const declarationCases = {
	"writes each entry of a first declaration with its owner and the server time":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.on(fixture.subscription("charge"), fixture.handler());
			await createdRecord(fixture);
			const from = await fixture.resources.serverTime();

			await app.start();

			const to = await fixture.resources.serverTime();
			const entries = await fixture.records.topicAnd("charge");

			assertClaim({
				claim:
					"each entry names its owner and a first-declared time read during the start",
				actual: entries.map((entry) => ownershipOf(entry, { from, to })),
				expected: [
					{ owner: NAMESPACE, state: "active", declaredDuringStart: true },
					{ owner: NAMESPACE, state: "active", declaredDuringStart: true },
				],
			});
		},

	"writes the entries of a topic and position that have none": async (
		fixture: ContractFixture,
	) => {
		await fixture.resources.createUnrecorded("charge");
		const app = fixture.instance();
		app.topic(fixture.topic);
		app.on(fixture.subscription("charge"), fixture.handler());

		await app.start();

		const entries = await fixture.records.topicAnd("charge");

		assertClaim({
			claim: "the start writes an entry for each resource it adopts",
			actual: entries.map((entry) => entry.kind),
			expected: ["present", "present"],
		});
	},

	"creates a topic another writer created first as the broker holds it": async (
		fixture: ContractFixture,
	) => {
		const differing = await fixture.resources.createDriftedTopic();

		const created = await fixture.resources.createTopic();

		assertClaim({
			claim:
				"the create resolves with each setting the other writer's topic holds differently",
			actual: created.settings.filter(
				(setting) => setting.declared !== setting.actual,
			),
			expected: Array.from(differing),
		});
	},

	"creates a position another writer created first as the broker holds it":
		async (fixture: ContractFixture) => {
			await fixture.resources.createUnrecorded("charge", {
				leaseMs: OTHER_WRITERS_LEASE_MS,
			});

			const created = await fixture.resources.createPosition("charge");

			assertClaim<PositionResource>({
				claim: "the create resolves with the position the broker holds",
				actual: created,
				expected: await fixture.resources.inspectPosition("charge"),
			});
		},

	"gives a topic found with no entry the settings its owner declares": async (
		fixture: ContractFixture,
	) => {
		await fixture.resources.createDriftedTopic();

		await declared(fixture);

		const later = await startedOwner(fixture, {});
		assertClaim({
			claim:
				"a start after the first declaration finds no broker setting that differs from it",
			actual: later.status().drift,
			expected: [],
		});
	},

	"reports each broker setting a declared topic holds differently as drift":
		async (fixture: ContractFixture) => {
			await declared(fixture);
			await fixture.resources.deleteTopic();
			const differing = await fixture.resources.createDriftedTopic();
			const app = fixture.instance();
			app.topic(fixture.topic);

			await app.start();

			assertClaim({
				claim: "the start reports each differing broker setting as drift",
				actual: app.status().drift,
				expected: differing.map((setting) => ({
					topic: fixture.topic,
					...setting,
				})),
			});
		},

	"reports what the record holds differently from a later declaration as drift without overwriting it":
		async (fixture: ContractFixture) => {
			const earlier = allowingAttempts(fixture, 3, {
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			});
			await earlier.start();
			const later = allowingAttempts(fixture, 7, {
				retention: Retention.untilAcknowledged({ maxAgeMs: DAY_MS }),
			});

			await later.start();

			assertClaim({
				claim:
					"the later start reports each setting the record holds differently, and the earlier instance, which matches the record, reports none",
				actual: {
					later: later.status().drift,
					earlier: earlier.status().drift,
				},
				expected: {
					later: [
						{
							topic: fixture.topic,
							field: "maxAgeMs",
							declared: DAY_MS,
							actual: HOUR_MS,
						},
						{
							topic: fixture.topic,
							namespace: NAMESPACE,
							subscription: "charge",
							field: "maxAttempts",
							declared: 7,
							actual: 3,
						},
					],
					earlier: [],
				},
			});
		},

	"holds a subscription on an undeclared topic in starting until the owner declares it":
		async (fixture: ContractFixture) => {
			const clock = new FakeClock();
			const app = fixture.instance({ clock });
			const handler = fixture.handler();
			const charge = app.on(fixture.subscription("charge"), handler);
			await app.start();
			const waiting = charge.state.status;
			const owner = fixture.instance();
			owner.topic(fixture.topic);
			await owner.start();

			clock.advance(DECLARATION_REREAD_PERIOD_MS);
			await fixture.poll(
				"the subscription runs once the owner declares its topic",
				() => charge.state.status === "running",
			);
			await owner.emit(fixture.topic, "declared", { id: "declared-1" });
			await fixture.until(
				"the admitted subscription handles an event",
				() => handler.events.items.length > 0,
			);

			assertClaim({
				claim:
					"the start resolves with the subscription waiting, and once admitted it handles the owner's event",
				actual: [waiting, handler.ids],
				expected: ["waiting", ["declared-1"]],
			});
		},

	"keeps every event sent before a waiting subscription notices its topic's owner":
		async (fixture: ContractFixture) => {
			const clock = new FakeClock();
			const app = fixture.instance({ clock });
			const handler = fixture.handler();
			app.on(fixture.subscription("charge"), handler);
			await app.start();
			const owner = await startedOwner(fixture, {});
			await emitNumbered(owner, fixture.topic, 2);

			clock.advance(DECLARATION_REREAD_PERIOD_MS);

			await fixture.until(
				"the subscription handles both events",
				() => handler.events.items.length >= 2,
			);
			assertClaim({
				claim:
					"the subscription handles what was sent while it still waited for the topic",
				actual: handler.payloads.toSorted(),
				expected: [1, 2],
			});
		},

	"keeps the events of a subscription whose service restarts before noticing its topic's owner":
		async (fixture: ContractFixture) => {
			const waiting = fixture.instance();
			waiting.on(fixture.subscription("charge"), fixture.handler());
			await waiting.start();
			const owner = await startedOwner(fixture, {});
			await emitNumbered(owner, fixture.topic, 2);
			await waiting.stop();
			const restarted = fixture.instance();
			const handler = fixture.handler();
			restarted.on(fixture.subscription("charge"), handler);

			await restarted.start();

			await fixture.until(
				"the restarted subscription handles both events",
				() => handler.events.items.length >= 2,
			);
			assertClaim({
				claim:
					"the restarted subscription handles what was sent before the restart",
				actual: handler.payloads.toSorted(),
				expected: [1, 2],
			});
		},

	"gives a topic a waiting subscription created the strategy its owner declares":
		async (fixture: ContractFixture) => {
			const waiting = fixture.instance();
			waiting.on(fixture.subscription("charge"), fixture.handler());
			await waiting.start();
			await waiting.stop();
			const owner = await startedOwner(fixture, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});
			const charge = fixture.handler();
			const charging = fixture.instance();
			charging.on(fixture.subscription("charge"), charge);
			await charging.start();
			await emitNumbered(owner, fixture.topic, 1);
			await fixture.until(
				"charge handles the event",
				() => charge.events.items.length > 0,
			);
			await charging.stop();
			const archive = fixture.handler();
			const archiving = fixture.instance();
			archiving.on(fixture.subscription("archive"), archive, {
				from: "retained",
			});

			await archiving.start();

			await fixture.until(
				"archive handles what the window kept",
				() => archive.events.items.length > 0,
			);
			assertClaim({
				claim:
					"a window topic keeps an event its only subscription acknowledged",
				actual: archive.payloads,
				expected: [1],
			});
		},

	"rejects an emit to an undeclared topic as not declared until the owner declares it":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			await app.start();
			const before = await outcomeOf(app.emit(fixture.topic, "before"));
			const owner = fixture.instance();
			owner.topic(fixture.topic);
			await owner.start();

			const after = await outcomeOf(app.emit(fixture.topic, "after"));

			assertClaim({
				claim:
					"an emit is rejected as not declared before the owner declares the topic and stored after",
				actual: [before, after],
				expected: ["PublishRejectedError: not-declared", "resolved"],
			});
		},

	"starts a retained subscription on a window topic at the oldest message the topic holds":
		async (fixture: ContractFixture) => {
			const owner = await startedOwner(fixture, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});
			await owner.emit(fixture.topic, "held", { id: "held-1" });
			const app = fixture.instance();
			const handler = fixture.handler();
			app.on(fixture.subscription("archive"), handler, {
				from: "retained",
			});

			await app.start();

			await fixture.until(
				"the retained subscription handles what the topic held before its first declaration",
				() => handler.events.items.length > 0,
			);

			assertClaim({
				claim: "the retained subscription handles the event the topic held",
				actual: handler.ids,
				expected: ["held-1"],
			});
		},

	"refuses a retained start on an untilAcknowledged topic without creating its position":
		async (fixture: ContractFixture) => {
			await startedOwner(fixture, {
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			});
			const app = fixture.instance();
			app.on(fixture.subscription("archive"), fixture.handler(), {
				from: "retained",
			});

			const refused = await outcomeOf(app.start());

			assertClaim({
				claim:
					"the start is refused naming from, and the subscription has no position",
				actual: [refused, await fixture.resources.positionParts("archive")],
				expected: ["InvalidDeclarationError: subscription.from", []],
			});
		},

	"starts a verifying instance over what a deploy step declared, leaving the entries as written":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			const written = await fixture.records.topicAnd("charge");
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(fixture.subscription("charge"), fixture.handler());

			await app.start({ declare: "verify" });

			await fixture.poll(
				"the verified subscription leaves starting",
				() => charge.state.status !== "starting",
			);

			assertClaim({
				claim:
					"the verifying start runs the subscription and leaves both entries as the deploy step wrote them",
				actual: [
					ending(charge.state),
					await fixture.records.topicAnd("charge"),
				],
				expected: ["running", written],
			});
		},

	"ends the subscriptions of a missing topic as not declared when verifying, creating nothing for them, and starts the rest":
		async (fixture: ContractFixture) => {
			const declaredTopic = `${fixture.topic}.declared`;
			const deployed = await outcomeOf(
				declared(fixture, { topic: declaredTopic, subscriptions: ["audit"] }),
			);
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.topic(declaredTopic);
			const charge = app.on(fixture.subscription("charge"), fixture.handler());
			const audit = app.on(
				{ topic: declaredTopic, subscription: "audit" },
				fixture.handler(),
			);

			await app.start({ declare: "verify" });

			await fixture.poll(
				"the declared topic's subscription leaves starting",
				() => audit.state.status !== "starting",
			);

			const entries = await fixture.records.topicAnd("charge");
			assertClaim({
				claim:
					"the missing topic's subscription ends as not declared with no topic, position or entry created, and the declared topic's subscription runs",
				actual: {
					deployed,
					charge: ending(charge.state),
					audit: ending(audit.state),
					topic: await fixture.resources.topicPresent(),
					position: await fixture.resources.positionParts("charge"),
					entries: entries.map((entry) => entry.kind),
				},
				expected: {
					deployed: "resolved",
					charge: { reason: "not-declared" },
					audit: "running",
					topic: false,
					position: [],
					entries: ["absent", "absent"],
				},
			});
		},

	"declares a topic and subscription two instances first declare at once as one entry and one set of resources":
		async (fixture: ContractFixture) => {
			const handlers = [fixture.handler(), fixture.handler()];
			const apps = handlers.map((handler) => {
				const app = fixture.instance();

				app.topic(fixture.topic);
				app.on(fixture.subscription("charge"), handler);

				return app;
			});

			const starts = await Promise.allSettled(apps.map((app) => app.start()));

			const producer = await startedProducer(fixture);
			await emitNumbered(producer, fixture.topic, 2);
			await fixture.until(
				"the two events are handled",
				() => handlers.flatMap((handler) => handler.events.items).length >= 2,
			);
			await Promise.all(apps.map((app) => app.stop()));

			const entries = await fixture.records.topicAnd("charge");
			assertClaim({
				claim:
					"both starts resolve, the topic and subscription each have an entry, and the instances handle each event once between them",
				actual: {
					starts: starts.map((start) => start.status),
					entries: entries.map((entry) => entry.kind),
					handled: handlers.flatMap(({ payloads }) => payloads).toSorted(),
				},
				expected: {
					starts: ["fulfilled", "fulfilled"],
					entries: ["present", "present"],
					handled: [1, 2],
				},
			});
		},

	"loses no pending or unread event when a racing first declaration creates the topic and its positions again":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["audit"] });
			const holding = fixture.holds.gate();
			const charge = fixture.handler(() => holding.passed);
			const app = fixture.instance();
			app.on(fixture.subscription("charge"), charge);
			await app.start();
			await emitNumbered(app, fixture.topic, 2);
			await fixture.until(
				"charge holds an event",
				() => charge.events.items.length > 0,
			);

			await fixture.resources.createUnrecorded("charge");
			await fixture.resources.createUnrecorded("audit");

			holding.open();
			const audit = fixture.handler();
			const reader = fixture.instance();
			reader.on(fixture.subscription("audit"), audit);
			await reader.start();
			await fixture.until(
				"both subscriptions handle both events",
				() => charge.events.items.length >= 2 && audit.events.items.length >= 2,
			);

			assertClaim({
				claim:
					"each subscription handles each event the topic held when it was created again",
				actual: [charge, audit].map((handler) => handler.payloads.toSorted()),
				expected: [
					[1, 2],
					[1, 2],
				],
			});
		},

	"records a declaration stating the defaults and one omitting them as the same entries":
		async (fixture: ContractFixture) => {
			const stated = fixture.instance();
			stated.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({
					maxAgeMs: DEFAULT_RETENTION_AGE_MS,
				}),
			});
			stated.on(fixture.subscription("charge"), fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS }),
				delivery: DeliveryMode.Competing,
			});
			await stated.declare();
			const written = await fixture.records.topicAnd("charge");
			const omitted = fixture.instance();
			omitted.topic(fixture.topic);
			omitted.on(fixture.subscription("charge"), fixture.handler());

			await omitted.declare();

			assertClaim({
				claim:
					"the declaration omitting the defaults reports no drift and leaves the entries as the stated one wrote them",
				actual: {
					drift: omitted.status().drift,
					entries: await fixture.records.topicAnd("charge"),
				},
				expected: { drift: [], entries: written },
			});
		},

	"records each subscription as owned by the namespace that declares it":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			const billing = fixture.instance({ namespace: "billing" });
			billing.on(fixture.subscription("charge"), fixture.handler());

			await billing.declare();

			const [topic, subscription] = await fixture.records.topicAnd("charge", {
				namespace: "billing",
			});

			assertClaim({
				claim:
					"the topic stays owned by the namespace that declared it, and the billing subscription is owned by billing",
				actual: { topic: ownerOf(topic), subscription: ownerOf(subscription) },
				expected: { topic: NAMESPACE, subscription: "billing" },
			});
		},
};
