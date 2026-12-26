import { Flume } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";

import { ContractFixture } from "../contract-fixture";
import { Gate } from "../gate";
import { deliveryGapsOf } from "../readings/delivery-gaps-of";
import { removedCount } from "../readings/removed-count";
import { reportedDeliveryGaps } from "../readings/reported-delivery-gaps";
import { SHORTEST_WINDOW } from "../shortest-retention";
import { AGE_PASSED_AND_SWEPT_MS } from "../sweep-period";
import { declareLateReader } from "./declare-late-reader";
import { emitNumbered } from "./emit-numbered";

export interface SweptWhileHeld {
	readonly app: Flume;
	readonly gate: Gate;
	readonly probe: FakeProbe;
	readonly probes: readonly FakeProbe[];
}

export async function sweptWhileHeld(
	fixture: ContractFixture,
	emitted: number,
): Promise<SweptWhileHeld> {
	const gate = fixture.holds.gate();
	const probe = new FakeProbe();
	const app = fixture.instance({ probe });
	const held = fixture.handler(() => gate.passed);

	app.topic(fixture.topic, { retention: SHORTEST_WINDOW });
	app.on(fixture.subscription("prompt"), fixture.handler());
	app.on(fixture.subscription("held"), held, { slots: 1 });
	await app.start();

	await emitNumbered(app, fixture.topic, emitted);
	await fixture.until(
		"the held subscription receives the first event",
		() => held.events.items.length === 1,
	);

	const lateProbe = new FakeProbe();
	const probes = [probe, lateProbe];

	await declareLateReader(fixture, { probe: lateProbe });
	await fixture.poll(
		"the sweeps count and report every message they removed",
		() =>
			["held", "late"].every(
				(name) =>
					removedCount(deliveryGapsOf(app, name)) >= emitted &&
					removedCount(reportedDeliveryGaps(probes, name)) >= emitted,
			),
		{ afterMs: AGE_PASSED_AND_SWEPT_MS },
	);

	return { app, gate, probe, probes };
}
