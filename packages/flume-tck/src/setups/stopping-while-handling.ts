import { Flume } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { Gate } from "../gate";

export const STOP_DEADLINE_MS = 2_000;

export interface Stopping {
	readonly stopped: Flume;
	readonly probe: FakeProbe;
	readonly running: Gate;
	readonly live: Flume;
	readonly survivor: CollectingHandler;
}

export async function stoppingWhileHandling(
	fixture: ContractFixture,
): Promise<Stopping> {
	const probe = new FakeProbe();
	const running = fixture.holds.gate();
	const held = fixture.handler(() => running.passed);
	const stopped = fixture.instance({ probe, stopDeadlineMs: STOP_DEADLINE_MS });
	const live = fixture.instance();
	const survivor = fixture.handler();

	stopped.topic(fixture.topic);
	stopped.on({ topic: fixture.topic, subscription: "charge" }, held);
	live.topic(fixture.topic);
	live.on({ topic: fixture.topic, subscription: "charge" }, survivor);

	await stopped.start();
	await stopped.emit(fixture.topic, 1);
	await fixture.until(
		"the stopping instance runs the event",
		() => held.events.items.length === 1,
	);
	await live.start();

	return { stopped, probe, running, live, survivor };
}
