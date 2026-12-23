import { EventHandler, Flume } from "@joaofnds/flume";
import { ContractFixture } from "../contract-fixture";

export function oneSlotCharge(
	fixture: ContractFixture,
	app: Flume,
	{
		handler,
		leaseMs,
	}: { readonly handler: EventHandler; readonly leaseMs: number },
): void {
	app.topic(fixture.topic);
	app.on({ topic: fixture.topic, subscription: "charge" }, handler, {
		leaseMs,
		slots: 1,
	});
}
