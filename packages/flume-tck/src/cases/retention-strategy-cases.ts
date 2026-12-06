import { Clock, MIN_RETENTION_AGE_MS, Retention } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ShiftedClock } from "../shifted-clock";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

const HOUR_MS = 60 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const EMITTED = 3;
/** What a broker that never removes an acknowledged message fails on first, before any claim about the case's own topic. */
export const CONTROL_REMOVED =
	"a control topic removes the event its only subscription acknowledged";

interface Acknowledged {
	readonly release: () => void;
}

/** Starts an instance on `clock` that declares the topic with `retention` and no subscription, and emits to it. Returns a wait that ends once a sweep of the topic that began after the emits has ended. */
async function emittedUnread(
	fixture: ContractFixture,
	retention: Retention,
	{ clock }: { clock?: Clock } = {},
): Promise<() => Promise<void>> {
	const sweeps = fixture.sweepRendezvous(1);
	const app = fixture.instance({ clock, sweeps });
	app.topic(fixture.topic, { retention });
	await app.start();

	for (let event = 1; event <= EMITTED; event += 1)
		await app.emit(fixture.topic, event);
	const begunBeforeEmitsEnded = sweeps.rounds;
	return () =>
		fixture.until(
			"a sweep that began after the emits ends",
			() =>
				sweeps.finished.items.some((round) => round > begunBeforeEmitsEnded),
			{ afterMs: 2 * LONGEST_SWEEP_PERIOD_MS },
		);
}

/** Starts a subscription that acknowledges each event at once, and another, when `holding`, that holds each until released, then emits one event and lets the first acknowledge it. Returns once a control topic every subscription reads has removed an event acknowledged after that one, so any removal the acknowledgement causes has run. */
async function acknowledgedByOne(
	fixture: ContractFixture,
	retention: Retention,
	{ holding }: { holding: boolean },
): Promise<Acknowledged> {
	const control = `${fixture.topic}.control`;
	const gate = fixture.gate();
	const probe = new FakeProbe();
	const app = fixture.instance({ probe });
	app.topic(fixture.topic, { retention });
	app.topic(control, {
		retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
	});
	app.on(fixture.topic, "prompt", fixture.handler());
	app.on(control, "prompt", fixture.handler());
	const held = fixture.handler(() => gate.passed);
	if (holding) app.on(fixture.topic, "held", held);
	await app.start();

	await app.emit(fixture.topic, 1);
	await fixture.poll("the prompt subscription acknowledges the event", () =>
		probe.processedCalls.some(
			({ sub }) => sub.topic === fixture.topic && sub.name === "prompt",
		),
	);
	if (holding)
		await fixture.until(
			"the held subscription receives the event",
			() => held.events.items.length === 1,
		);
	await app.emit(control, 1);
	await fixture.readUntil(
		CONTROL_REMOVED,
		async () => (await fixture.topicLength(control)) === 0,
	);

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
			const sweptSinceEmits = await emittedUnread(
				fixture,
				Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS }),
			);

			await sweptSinceEmits();

			assertClaim({
				claim:
					"a window topic keeps every message inside its age while no subscription reads it",
				actual: await fixture.topicLength(),
				expected: EMITTED,
			});
		},

	"keeps every message inside its age by the server's clock while the instance's clock runs ten minutes ahead":
		async (fixture: ContractFixture) => {
			const sweptSinceEmits = await emittedUnread(
				fixture,
				Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS }),
				{ clock: new ShiftedClock(TEN_MINUTES_MS) },
			);

			await sweptSinceEmits();

			assertClaim({
				claim:
					"a window topic keeps every message the server's clock holds inside its age, whatever the instance's clock reads",
				actual: await fixture.topicLength(),
				expected: EMITTED,
			});
		},
};
