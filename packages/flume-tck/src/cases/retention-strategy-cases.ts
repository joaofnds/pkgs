import { Retention } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

const HOUR_MS = 60 * 60 * 1000;
/** Longer than a broker that removes acknowledged messages may hold a removal back, a second. */
const REMOVAL_SETTLES_MS = 1_500;

interface Acknowledged {
	readonly release: () => void;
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
};
