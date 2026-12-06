import {
	Flume,
	InvalidDeclarationError,
	PublishRefusedError,
	Retention,
} from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { outcomeOf } from "../outcome";

const HOUR_MS = 60 * 60 * 1000;

function refusalReason(outcome: unknown): unknown {
	return outcome instanceof PublishRefusedError ? outcome.reason : outcome;
}

async function startedOwner(
	fixture: ContractFixture,
	retention: Retention,
): Promise<Flume> {
	const owner = fixture.instance();
	owner.topic(fixture.topic, { retention });
	await owner.start();
	return owner;
}

async function startedProducer(fixture: ContractFixture): Promise<Flume> {
	const producer = fixture.instance();
	await producer.start();
	return producer;
}

export const topicLimitCases = {
	"refuses an emit as full once a topic holds maxEntries messages": async (
		fixture: ContractFixture,
	) => {
		const owner = await startedOwner(
			fixture,
			Retention.window({ maxAgeMs: HOUR_MS, maxEntries: 2 }),
		);
		await owner.emit(fixture.topic, 1);
		await owner.emit(fixture.topic, 2);
		const producer = await startedProducer(fixture);

		const outcome = await outcomeOf(producer.emit(fixture.topic, 3));

		assertClaim({
			claim:
				"an emit to a topic holding maxEntries messages is refused as full",
			actual: refusalReason(outcome),
			expected: "full",
		});
	},
};

export const byteLimitCases = {
	"refuses an emit as full when it would take a topic past maxBytes": async (
		fixture: ContractFixture,
	) => {
		const owner = await startedOwner(
			fixture,
			Retention.window({ maxAgeMs: HOUR_MS, maxBytes: 1 }),
		);

		const outcome = await outcomeOf(owner.emit(fixture.topic, 1));

		assertClaim({
			claim:
				"an emit that would take the topic past maxBytes is refused as full",
			actual: refusalReason(outcome),
			expected: "full",
		});
	},
};

export const byteLimitRefusalCases = {
	"refuses a topic declared with maxBytes on a broker that cannot cap bytes":
		async (fixture: ContractFixture) => {
			const owner = fixture.instance();

			const declaring = () =>
				owner.topic(fixture.topic, {
					retention: Retention.window({ maxAgeMs: HOUR_MS, maxBytes: 1 }),
				});

			assertClaim({
				claim: "the declaration is refused naming retention.maxBytes",
				actual: declarationRefusal(declaring),
				expected: "retention.maxBytes",
			});
		},
};

function declarationRefusal(declare: () => void): unknown {
	try {
		declare();
		return "declared";
	} catch (error) {
		return error instanceof InvalidDeclarationError ? error.field : error;
	}
}
