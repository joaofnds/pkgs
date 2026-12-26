import { Retention } from "@joaofnds/flume";
import { MIN_RETENTION_AGE_MS } from "@joaofnds/flume/adapter/testing";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { HOUR_MS } from "../hour";
import { emittedUnread } from "../setups/emitted-unread";
import { PromptReader } from "../setups/prompt-reader";
import { ShiftedClock } from "../shifted-clock";
import { SHORTEST_WINDOW } from "../shortest-retention";
import { SHORTEST_WINDOW_SWEEP_PERIOD_MS } from "../sweep-period";

const TEN_MINUTES_MS = 10 * 60 * 1000;
const EMITTED = 3;

export const retentionStrategyCases = {
	"removes a message from an untilAcknowledged topic once every subscription acknowledged it":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			});
			app.on(fixture.subscription("charge"), fixture.handler());
			app.on(fixture.subscription("audit"), fixture.handler());
			await app.start();

			await app.emit(fixture.topic, 1);

			await fixture.resources.topicLengthReaching(0);
		},

	"keeps a message on an untilAcknowledged topic while one of its subscriptions holds it":
		async (fixture: ContractFixture) => {
			const released = fixture.holds.gate();
			const held = fixture.handler(() => released.passed);
			const prompt = new PromptReader(
				fixture,
				Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			);
			prompt.app.on(fixture.subscription("held"), held);
			await prompt.app.start();

			await prompt.emitAcknowledged();
			await fixture.until(
				"the held subscription receives the event",
				() => held.events.items.length === 1,
			);
			await prompt.passRemovals();

			assertClaim({
				claim:
					"an untilAcknowledged topic keeps a message one subscription still holds",
				actual: await fixture.resources.topicLength(),
				expected: 1,
			});
		},

	"keeps an acknowledged message on a window topic": async (
		fixture: ContractFixture,
	) => {
		const prompt = new PromptReader(
			fixture,
			Retention.window({ maxAgeMs: HOUR_MS }),
		);
		await prompt.app.start();

		await prompt.emitAcknowledged();
		await prompt.passRemovals();

		assertClaim({
			claim: "a window topic keeps a message every subscription acknowledged",
			actual: await fixture.resources.topicLength(),
			expected: 1,
		});
	},

	"keeps nothing on an untilAcknowledged topic no subscription reads": async (
		fixture: ContractFixture,
	) => {
		await emittedUnread(fixture, {
			retention: Retention.untilAcknowledged({
				maxAgeMs: MIN_RETENTION_AGE_MS,
			}),
			count: EMITTED,
		});
		await fixture.resources.topicLengthReaching(0, {
			afterMs: SHORTEST_WINDOW_SWEEP_PERIOD_MS,
		});
	},

	"keeps every message inside its age on a window topic no subscription reads":
		async (fixture: ContractFixture) => {
			const emitted = await emittedUnread(fixture, {
				retention: SHORTEST_WINDOW,
				count: EMITTED,
			});

			await emitted.untilSweptAgain();

			assertClaim({
				claim:
					"a window topic keeps every message inside its age while no subscription reads it",
				actual: await fixture.resources.topicLength(),
				expected: EMITTED,
			});
		},

	"keeps every message inside its age by the server's clock while the instance's clock runs ten minutes ahead":
		async (fixture: ContractFixture) => {
			const emitted = await emittedUnread(fixture, {
				retention: SHORTEST_WINDOW,
				count: EMITTED,
				clock: new ShiftedClock(fixture.clock, TEN_MINUTES_MS),
			});

			await emitted.untilSweptAgain();

			assertClaim({
				claim:
					"a window topic keeps every message the server's clock holds inside its age, whatever the instance's clock reads",
				actual: await fixture.resources.topicLength(),
				expected: EMITTED,
			});
		},
};
