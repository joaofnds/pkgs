import {
	DeliveryMode,
	PositionResource,
	Retention,
	RetryPolicy,
} from "@joaofnds/flume";
import {
	DECLARATION_REREAD_PERIOD_MS,
	DEFAULT_MAX_ATTEMPTS,
	DEFAULT_RETENTION_AGE_MS,
	FakeClock,
} from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { NAMESPACE } from "../drivers/case-names";
import { HOUR_MS } from "../hour";
import { ending } from "../readings/ending";
import { outcomeOf } from "../readings/outcome-of";
import { ownerOf } from "../readings/owner-of";
import { ownershipOf } from "../readings/ownership-of";
import { createdRecord } from "../setups/created-record";
import { declared } from "../setups/declared";
import { emitNumbered } from "../setups/emit-numbered";
import { startedOwner } from "../setups/started-owner";
import { startedProducer } from "../setups/started-producer";

const DAY_MS = 24 * HOUR_MS;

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
			expected: [...differing],
		});
	},

	"creates a position another writer created first as the broker holds it":
		async (fixture: ContractFixture) => {
			await fixture.resources.createUnrecorded("charge", { leaseMs: 5_000 });

			const created = await fixture.resources.createPosition("charge");

			assertClaim<PositionResource>({
				claim: "the create resolves with the position the broker holds",
				actual: created,
				expected: await fixture.resources.inspectPosition("charge"),
			});
		},

	"reports each broker setting a topic created elsewhere holds as drift":
		async (fixture: ContractFixture) => {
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
			const earlier = fixture.instance();
			earlier.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			});
			earlier.on(fixture.subscription("charge"), fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: 3 }),
			});
			await earlier.start();
			const later = fixture.instance();
			later.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: DAY_MS }),
			});
			later.on(fixture.subscription("charge"), fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: 7 }),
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
					"the start resolves with the subscription waiting in starting, and once admitted it handles the owner's event",
				actual: [waiting, handler.ids],
				expected: ["starting", ["declared-1"]],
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
				expected: ["InvalidDeclarationError: from", []],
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

			assertClaim({
				claim:
					"the missing topic's subscription ends as not declared with no topic, position or entry created, and the declared topic's subscription runs",
				actual: {
					deployed,
					charge: ending(charge.state),
					audit: ending(audit.state),
					topic: await fixture.resources.topicPresent(),
					position: await fixture.resources.positionParts("charge"),
					entries: (await fixture.records.topicAnd("charge")).map(
						(entry) => entry.kind,
					),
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

			assertClaim({
				claim:
					"both starts resolve, the topic and subscription each have an entry, and the instances handle each event once between them",
				actual: {
					starts: starts.map((start) => start.status),
					entries: (await fixture.records.topicAnd("charge")).map(
						(entry) => entry.kind,
					),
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
