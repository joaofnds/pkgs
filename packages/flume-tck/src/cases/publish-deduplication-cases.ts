import { Flume, Retention } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

const HOUR_MS = 60 * 60 * 1000;
/** A window two emits always finish inside. */
const LONG_WINDOW_MS = HOUR_MS;
const SHORT_WINDOW_MS = 1_000;
const EVENT_ID = "x";

async function startedOwner(
	fixture: ContractFixture,
	deduplicationWindowMs: number,
	topic = fixture.topic,
): Promise<void> {
	const owner = fixture.instance();

	owner.topic(topic, {
		retention: Retention.window({ maxAgeMs: HOUR_MS }),
		deduplicationWindowMs,
	});
	await owner.start();
}

async function startedProducer(
	fixture: ContractFixture,
	options: { readonly deduplication: boolean; readonly namespace?: string },
): Promise<Flume> {
	const producer = fixture.instance(options);

	await producer.start();

	return producer;
}

export const publishDeduplicationCases = {
	"stores an event emitted twice inside its topic's window once with deduplication on":
		async (fixture: ContractFixture) => {
			await startedOwner(fixture, LONG_WINDOW_MS);
			const producer = await startedProducer(fixture, { deduplication: true });

			await producer.emit(fixture.topic, 1, { id: EVENT_ID });
			await producer.emit(fixture.topic, 1, { id: EVENT_ID });

			assertClaim({
				claim:
					"an event emitted twice with one id inside the window is stored once with deduplication on",
				actual: await fixture.topicLength(),
				expected: 1,
			});
		},

	"stores an event emitted twice inside its topic's window twice with deduplication off":
		async (fixture: ContractFixture) => {
			await startedOwner(fixture, LONG_WINDOW_MS);
			const producer = await startedProducer(fixture, {
				deduplication: false,
			});

			await producer.emit(fixture.topic, 1, { id: EVENT_ID });
			await producer.emit(fixture.topic, 1, { id: EVENT_ID });

			assertClaim({
				claim:
					"an event emitted twice with one id inside the window is stored twice with deduplication off",
				actual: await fixture.topicLength(),
				expected: 2,
			});
		},

	"stores an event emitted again after its topic's window again with deduplication on":
		async (fixture: ContractFixture) => {
			await startedOwner(fixture, SHORT_WINDOW_MS);
			const producer = await startedProducer(fixture, { deduplication: true });
			await producer.emit(fixture.topic, 1, { id: EVENT_ID });

			await fixture.poll(
				"an emit of the same id after the window is stored",
				async () => {
					await producer.emit(fixture.topic, 1, { id: EVENT_ID });
					return (await fixture.topicLength()) === 2;
				},
				{ afterMs: SHORT_WINDOW_MS },
			);
		},

	"stores an event emitted again inside its topic's window once after a shorter window has ended":
		async (fixture: ContractFixture) => {
			const shorter = `${fixture.topic}.shorter`;
			await startedOwner(fixture, LONG_WINDOW_MS);
			await startedOwner(fixture, SHORT_WINDOW_MS, shorter);
			const producer = await startedProducer(fixture, { deduplication: true });
			await producer.emit(fixture.topic, 1, { id: EVENT_ID });
			await producer.emit(shorter, 1, { id: EVENT_ID });

			await fixture.poll(
				"the shorter window ends",
				async () => {
					await producer.emit(shorter, 1, { id: EVENT_ID });
					return (await fixture.topicLength(shorter)) === 2;
				},
				{ afterMs: SHORT_WINDOW_MS },
			);
			await producer.emit(fixture.topic, 1, { id: EVENT_ID });

			assertClaim({
				claim:
					"an event emitted again once a shorter window on another topic has ended is still stored once",
				actual: await fixture.topicLength(),
				expected: 1,
			});
		},

	"stores one event id emitted by two namespaces twice with deduplication on":
		async (fixture: ContractFixture) => {
			await startedOwner(fixture, LONG_WINDOW_MS);
			const a = await startedProducer(fixture, {
				deduplication: true,
				namespace: "a",
			});
			const b = await startedProducer(fixture, {
				deduplication: true,
				namespace: "b",
			});

			await a.emit(fixture.topic, 1, { id: EVENT_ID });
			await b.emit(fixture.topic, 2, { id: EVENT_ID });

			assertClaim({
				claim:
					"one event id emitted by two namespaces is stored for each with deduplication on",
				actual: await fixture.topicLength(),
				expected: 2,
			});
		},
};
