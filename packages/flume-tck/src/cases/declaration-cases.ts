import {
	DeliveryMode,
	Flume,
	InvalidDeclarationError,
	PublishRejectedError,
	Retention,
	RetryPolicy,
} from "@joaofnds/flume";
import {
	DEFAULT_MAX_ATTEMPTS,
	DEFAULT_RETENTION_AGE_MS,
	FakeClock,
} from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { DECLARATION_REREAD_PERIOD_MS } from "../declaration-reread-period";
import { ending } from "../ending";
import { outcomeOf } from "../outcome";
import { RecordEntry } from "../record-entry";

const HOUR_MS = 3_600_000;

function ownership(
	entry: RecordEntry,
	start: { readonly from: number; readonly to: number },
) {
	if (entry.kind === "absent") return entry;

	return {
		owner: entry.owner,
		state: entry.state,
		declaredDuringStart:
			entry.declaredAt >= start.from && entry.declaredAt <= start.to,
	};
}

export const declarationCases = {
	"writes each entry of a first declaration with its owner and the server time":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", fixture.handler());
			const from = await fixture.serverTime();

			await app.start();

			const to = await fixture.serverTime();
			const entries = await fixture.entries("charge");

			assertClaim({
				claim:
					"each entry names its owner and a first-declared time read during the start",
				actual: entries.map((entry) => ownership(entry, { from, to })),
				expected: [
					{ owner: "tck", state: "active", declaredDuringStart: true },
					{ owner: "tck", state: "active", declaredDuringStart: true },
				],
			});
		},

	"writes the entries of a topic and position that have none": async (
		fixture: ContractFixture,
	) => {
		await fixture.createResources("charge");
		const app = fixture.instance();
		app.topic(fixture.topic);
		app.on(fixture.topic, "charge", fixture.handler());

		await app.start();

		const entries = await fixture.entries("charge");

		assertClaim({
			claim: "the start writes an entry for each resource it adopts",
			actual: entries.map((entry) => entry.kind),
			expected: ["present", "present"],
		});
	},

	"reports each broker setting a topic created elsewhere holds as drift":
		async (fixture: ContractFixture) => {
			const differing = await fixture.createDriftedTopic();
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
				retention: Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
			});
			earlier.on(fixture.topic, "charge", fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: 3 }),
			});
			await earlier.start();
			const later = fixture.instance();
			later.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: 86_400_000 }),
			});
			later.on(fixture.topic, "charge", fixture.handler(), {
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
							declared: 86_400_000,
							actual: 3_600_000,
						},
						{
							topic: fixture.topic,
							namespace: "tck",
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
			const charge = app.on(fixture.topic, "charge", handler);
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
				actual: [waiting, handler.events.items.map((event) => event.id)],
				expected: ["starting", ["declared-1"]],
			});
		},

	"rejects an emit to an undeclared topic as not declared until the owner declares it":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			await app.start();
			const before = await app
				.emit(fixture.topic, "before")
				.then(() => "stored", notDeclared);
			const owner = fixture.instance();
			owner.topic(fixture.topic);
			await owner.start();

			const after = await app
				.emit(fixture.topic, "after")
				.then(() => "stored", notDeclared);

			assertClaim({
				claim:
					"an emit is rejected as not declared before the owner declares the topic and stored after",
				actual: [before, after],
				expected: ["not-declared", "stored"],
			});
		},

	"starts a retained subscription on a window topic at the oldest message the topic holds":
		async (fixture: ContractFixture) => {
			const owner = await topicOwner(
				fixture,
				Retention.window({ maxAgeMs: HOUR_MS }),
			);
			await owner.emit(fixture.topic, "held", { id: "held-1" });
			const app = fixture.instance();
			const handler = fixture.handler();
			app.on(fixture.topic, "archive", handler, { from: "retained" });

			await app.start();

			await fixture.until(
				"the retained subscription handles what the topic held before its first declaration",
				() => handler.events.items.length > 0,
			);

			assertClaim({
				claim: "the retained subscription handles the event the topic held",
				actual: handler.events.items.map((event) => event.id),
				expected: ["held-1"],
			});
		},

	"refuses a retained start on an untilAcknowledged topic without creating its position":
		async (fixture: ContractFixture) => {
			await topicOwner(
				fixture,
				Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			);
			const app = fixture.instance();
			app.on(fixture.topic, "archive", fixture.handler(), { from: "retained" });

			const refused = await app.start().then(() => "started", refusedField);

			assertClaim({
				claim:
					"the start is refused naming from, and the subscription has no position",
				actual: [refused, await fixture.positionPresent("archive")],
				expected: ["from", false],
			});
		},

	"starts a verifying instance over what a deploy step declared, leaving the entries as written":
		async (fixture: ContractFixture) => {
			const deploy = fixture.instance();
			deploy.topic(fixture.topic);
			deploy.on(fixture.topic, "charge", fixture.handler());
			await deploy.declare();
			const declared = await fixture.entries("charge");
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(fixture.topic, "charge", fixture.handler());

			await app.start({ declare: "verify" });

			await fixture.poll(
				"the verified subscription leaves starting",
				() => charge.state.status !== "starting",
			);

			assertClaim({
				claim:
					"the verifying start runs the subscription and leaves both entries as the deploy step wrote them",
				actual: [ending(charge.state), await fixture.entries("charge")],
				expected: ["running", declared],
			});
		},

	"ends the subscriptions of a missing topic as not declared when verifying, creating nothing for them, and starts the rest":
		async (fixture: ContractFixture) => {
			const declaredTopic = `${fixture.topic}.declared`;
			const deploy = fixture.instance();
			deploy.topic(declaredTopic);
			deploy.on(declaredTopic, "audit", fixture.handler());
			const deployed = await outcomeOf(deploy.declare());
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.topic(declaredTopic);
			const charge = app.on(fixture.topic, "charge", fixture.handler());
			const audit = app.on(declaredTopic, "audit", fixture.handler());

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
					topic: await fixture.topicPresent(),
					position: await fixture.positionPresent("charge"),
					entries: (await fixture.entries("charge")).map((entry) => entry.kind),
				},
				expected: {
					deployed: "resolved",
					charge: { reason: "not-declared" },
					audit: "running",
					topic: false,
					position: false,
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
				app.on(fixture.topic, "charge", handler);

				return app;
			});

			const starts = await Promise.allSettled(apps.map((app) => app.start()));

			const producer = fixture.instance();
			await producer.start();
			await producer.emit(fixture.topic, 1);
			await producer.emit(fixture.topic, 2);
			await fixture.until(
				"the two events are handled",
				() => handlers.flatMap((handler) => handler.events.items).length >= 2,
			);

			assertClaim({
				claim:
					"both starts resolve, the topic and subscription each have an entry, and the instances handle each event once between them",
				actual: {
					starts: starts.map((start) => start.status),
					entries: (await fixture.entries("charge")).map((entry) => entry.kind),
					handled: handlers
						.flatMap((handler) =>
							handler.events.items.map((event) => event.payload),
						)
						.toSorted(),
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
			const deploy = fixture.instance();
			deploy.topic(fixture.topic);
			deploy.on(fixture.topic, "audit", fixture.handler());
			await deploy.declare();
			const holding = fixture.gate();
			const charge = fixture.handler(() => holding.passed);
			const app = fixture.instance();
			app.on(fixture.topic, "charge", charge);
			await app.start();
			await app.emit(fixture.topic, 1);
			await app.emit(fixture.topic, 2);
			await fixture.until(
				"charge holds an event",
				() => charge.events.items.length > 0,
			);

			await fixture.createResources("charge");
			await fixture.createResources("audit");

			holding.open();
			const audit = fixture.handler();
			const reader = fixture.instance();
			reader.on(fixture.topic, "audit", audit);
			await reader.start();
			await fixture.until(
				"both subscriptions handle both events",
				() => charge.events.items.length >= 2 && audit.events.items.length >= 2,
			);

			assertClaim({
				claim:
					"each subscription handles each event the topic held when it was created again",
				actual: [charge, audit].map((handler) =>
					handler.events.items.map((event) => event.payload).toSorted(),
				),
				expected: [
					[1, 2],
					[1, 2],
				],
			});
		},

	"records a declaration stating the defaults and one omitting them as the same entries, each subscription's owned by its namespace":
		async (fixture: ContractFixture) => {
			const stated = fixture.instance();
			stated.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({
					maxAgeMs: DEFAULT_RETENTION_AGE_MS,
				}),
			});
			stated.on(fixture.topic, "charge", fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS }),
				delivery: DeliveryMode.Competing,
			});
			await stated.declare();
			const written = await fixture.entries("charge");
			const omitted = fixture.instance();
			omitted.topic(fixture.topic);
			omitted.on(fixture.topic, "charge", fixture.handler());
			const billing = fixture.instance({ namespace: "billing" });
			billing.on(fixture.topic, "charge", fixture.handler());

			await omitted.declare();
			await billing.declare();

			const [, billingEntry] = await fixture.entries("charge", {
				namespace: "billing",
			});

			assertClaim({
				claim:
					"the declaration omitting the defaults reports no drift and leaves the entries as the stated one wrote them, and the billing subscription's entry is owned by billing",
				actual: {
					drift: omitted.status().drift,
					entries: await fixture.entries("charge"),
					billingOwner:
						billingEntry?.kind === "present"
							? billingEntry.owner
							: billingEntry,
				},
				expected: { drift: [], entries: written, billingOwner: "billing" },
			});
		},
};

async function topicOwner(
	fixture: ContractFixture,
	retention: Retention,
): Promise<Flume> {
	const owner = fixture.instance();

	owner.topic(fixture.topic, { retention });
	await owner.start();

	return owner;
}

function refusedField(error: unknown): unknown {
	return error instanceof InvalidDeclarationError ? error.field : error;
}

function notDeclared(error: unknown): unknown {
	return error instanceof PublishRejectedError ? error.reason : error;
}
