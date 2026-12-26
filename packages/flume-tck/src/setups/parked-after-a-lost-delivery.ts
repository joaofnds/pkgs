import { RetryPolicy } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";

import { ContractFixture } from "../contract-fixture";
import { EVERY_PARKED } from "../every-parked";
import { fails } from "../handlers/fails";
import { listed } from "../readings/listed";

export interface LostDeliveryOutcome {
	readonly runs: readonly number[];
	readonly parked: readonly unknown[];
}

export async function parkedAfterALostDelivery(
	fixture: ContractFixture,
	maxAttempts: number,
): Promise<LostDeliveryOutcome> {
	const probe = new FakeProbe();
	const { app, readAgainWithinMs } = await fixture.instanceLosingADelivery(
		"charge",
		{ probe },
	);
	const handler = fixture.handler(fails);

	app.topic(fixture.topic);
	app.on(fixture.subscription("charge"), handler, {
		leaseMs: MIN_LEASE_MS,
		retry: new RetryPolicy({ maxAttempts }),
	});
	await app.start();

	await app.emit(fixture.topic, 1, { id: "order-1" });
	await fixture.poll(
		"the delivery is parked",
		() => probe.parkedCalls.length > 0,
		{ afterMs: MIN_LEASE_MS + readAgainWithinMs + fixture.retryLatenessMs },
	);

	const parked = await app.parked(fixture.subscription("charge"), EVERY_PARKED);

	return { runs: handler.deliveryCounts, parked: parked.map(listed) };
}
