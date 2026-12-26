import { SubscriptionHealth } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";

import { ContractFixture } from "../contract-fixture";
import { SHORTEST_WINDOW_SWEEP_PERIOD_MS } from "../sweep-period";
import { recreateCharge } from "./recreate-charge";
import { retiredCharge } from "./retired-charge";
import { sweeping } from "./sweeping";

export async function recreatedUnderADelete(
	fixture: ContractFixture,
	probe: FakeProbe,
): Promise<SubscriptionHealth> {
	const hold = fixture.holds.deletes();
	await sweeping(fixture, { deletes: hold });
	await retiredCharge(fixture);
	await fixture.until(
		"a sweep reads the retired entry and reaches its delete",
		() => hold.held.items.includes("charge"),
		{ afterMs: SHORTEST_WINDOW_SWEEP_PERIOD_MS },
	);
	const { app, charge } = await recreateCharge(fixture, { probe });
	await app.start();

	hold.release();
	await fixture.poll(
		"the recreated subscription ends once the sweep deletes its position",
		() => charge.state.status === "terminal",
	);

	return charge;
}
