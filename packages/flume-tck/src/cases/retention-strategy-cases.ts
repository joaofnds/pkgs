import { Clock, MIN_RETENTION_AGE_MS, Retention } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ShiftedClock } from "../shifted-clock";

const HOUR_MS = 60 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
/** Longer than a broker that removes acknowledged messages may hold a removal back, a second. */
const REMOVAL_SETTLES_MS = 1_500;
const EMITTED = 3;
/** The longest period a sweep of a topic with the shortest age waits, a tenth of that age. */
const LONGEST_SWEEP_PERIOD_MS = MIN_RETENTION_AGE_MS / 10;

interface Acknowledged {
	readonly release: () => void;
}

/** Starts an instance on `clock` that declares the topic with `retention` and no subscription, and emits to it. */
async function emittedUnread(
	fixture: ContractFixture,
	retention: Retention,
	{ clock }: { clock?: Clock } = {},
): Promise<void> {
	const app = fixture.instance({ clock });
	app.topic(fixture.topic, { retention });
	await app.start();

	for (let event = 1; event <= EMITTED; event += 1)
		await app.emit(fixture.topic, event);
}

/** Starts a subscription that acknowledges each event at once, and another, when `holding`, that holds each until released, then emits one event and lets the first acknowledge it. */
async function acknowledgedByOne(
	fixture: ContractFixture,
	retention: Retention,
	{ holding }: { holding: boolean },
): Promise<Acknowledged> {
	const gate = fixture.gate();
	const probe = new FakeProbe();
	const app = fixture.instance({ probe });
	app.topic(fixture.topic, { retention });
	app.on(fixture.topic, "prompt", fixture.handler());
	const held = fixture.handler(() => gate.passed);
	if (holding) app.on(fixture.topic, "held", held);
	await app.start();

	await app.emit(fixture.topic, 1);
	await fixture.poll("the prompt subscription acknowledges the event", () =>
		probe.processedCalls.some(({ sub }) => sub.name === "prompt"),
	);
	if (holding)
		await fixture.until(
			"the held subscription receives the event",
			() => held.events.items.length === 1,
		);
	await fixture.elapse(REMOVAL_SETTLES_MS);

	return { release: () => gate.open() };
}

export const retentionStrategyCases = {
	"removes a message from an untilAcknowledged topic once every subscription acknowledged it":
		async (fixture: ContractFixture) => {
			const { release } = await acknowledgedByOne(
				fixture,
				Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
				{ holding: true },
			);
			const whileHeld = await fixture.topicLength();

			release();
			await fixture.topicLengthReaching(0);

			assertClaim({
				claim:
					"an untilAcknowledged topic keeps a message one subscription still holds",
				actual: whileHeld,
				expected: 1,
			});
		},

	"keeps an acknowledged message on a window topic": async (
		fixture: ContractFixture,
	) => {
		await acknowledgedByOne(fixture, Retention.window({ maxAgeMs: HOUR_MS }), {
			holding: false,
		});

		assertClaim({
			claim: "a window topic keeps a message every subscription acknowledged",
			actual: await fixture.topicLength(),
			expected: 1,
		});
	},

	"keeps nothing on an untilAcknowledged topic no subscription reads": async (
		fixture: ContractFixture,
	) => {
		await emittedUnread(
			fixture,
			Retention.untilAcknowledged({ maxAgeMs: MIN_RETENTION_AGE_MS }),
		);

		await fixture.topicLengthReaching(0, { afterMs: LONGEST_SWEEP_PERIOD_MS });
	},

	"keeps every message inside its age on a window topic no subscription reads":
		async (fixture: ContractFixture) => {
			await emittedUnread(
				fixture,
				Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS }),
			);

			await fixture.elapse(2 * LONGEST_SWEEP_PERIOD_MS);

			assertClaim({
				claim:
					"a window topic keeps every message inside its age while no subscription reads it",
				actual: await fixture.topicLength(),
				expected: EMITTED,
			});
		},

	"keeps every message inside its age by the server's clock while the instance's clock runs ten minutes ahead":
		async (fixture: ContractFixture) => {
			await emittedUnread(
				fixture,
				Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS }),
				{ clock: new ShiftedClock(TEN_MINUTES_MS) },
			);

			await fixture.elapse(2 * LONGEST_SWEEP_PERIOD_MS);

			assertClaim({
				claim:
					"a window topic keeps every message the server's clock holds inside its age, whatever the instance's clock reads",
				actual: await fixture.topicLength(),
				expected: EMITTED,
			});
		},
};
