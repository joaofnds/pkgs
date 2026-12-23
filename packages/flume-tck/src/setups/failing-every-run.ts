import { DEFAULT_MAX_ATTEMPTS, FakeProbe } from "@joaofnds/flume/testing";
import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { fails } from "../handlers/fails";
import { TimedHandler } from "../handlers/timed-handler";
import { TimedRun } from "../handlers/timed-run";
import { retryBudgetMs } from "../retry-curve";
import { charging } from "./charging";

export interface FailingRuns {
	readonly runs: Collector<TimedRun>;
	readonly probe: FakeProbe;
}

export async function failingEveryRun(
	fixture: ContractFixture,
): Promise<FailingRuns> {
	const runs = fixture.collector<TimedRun>();
	const probe = new FakeProbe();
	const app = fixture.instance({ probe });

	await charging(fixture, app, new TimedHandler(fixture.clock, runs, fails));
	await app.emit(fixture.topic, 1);
	await fixture.until(
		"the handler runs on every attempt",
		() => runs.items.length === DEFAULT_MAX_ATTEMPTS,
		{
			afterMs: retryBudgetMs({
				attempts: DEFAULT_MAX_ATTEMPTS,
				retryLatenessMs: fixture.retryLatenessMs,
			}),
		},
	);

	return { runs, probe };
}
