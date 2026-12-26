import { Flume, SubscriptionHealth } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";

import { ContractFixture } from "../contract-fixture";
import { declinesAfter } from "../handlers/declines-after";
import { charging } from "./charging";

export interface ParkedIntoDeletedParking {
	readonly app: Flume;
	readonly charge: SubscriptionHealth;
}

export async function parkedIntoDeletedParking(
	fixture: ContractFixture,
	orderId: string,
): Promise<ParkedIntoDeletedParking> {
	const probe = new FakeProbe();
	const app = fixture.instance({ probe });
	const holding = fixture.holds.gate();
	const declining = fixture.handler(declinesAfter(holding));
	const charge = await charging(fixture, app, declining);
	await app.emit(fixture.topic, 1, { id: orderId });
	await fixture.until(
		"the handler holds the delivery",
		() => declining.events.items.length === 1,
	);
	await fixture.parking.delete("charge");

	holding.open();
	await fixture.poll(
		"the park fails and the subscription ends",
		() =>
			probe.parkFailedCalls.length > 0 && charge.state.status === "terminal",
	);

	return { app, charge };
}
