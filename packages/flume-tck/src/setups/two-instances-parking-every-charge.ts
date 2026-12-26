import { Event, Flume } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";

import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { declines } from "../handlers/declines";
import { failsFirstAttempt } from "../handlers/fails-first-attempt";
import { Fault } from "../handlers/fault";
import { latestRetryStartMs } from "../retry-curve";
import { charging } from "./charging";
import { emitUnderOwnIds } from "./emit-under-own-ids";

const CHARGES = ["first", "second", "third"];

export interface ParkedCharges {
	readonly app: Flume;
	readonly other: Flume;
	readonly charge: CollectingHandler;
	readonly refund: CollectingHandler;
}

export async function twoInstancesParkingEveryCharge(
	fixture: ContractFixture,
): Promise<ParkedCharges> {
	const probe = new FakeProbe();
	const provider = new Fault();
	const charge = fixture.handler(async (event: Event) => {
		if (!provider.present) return;

		await failsFirstAttempt(event);
		await declines();
	});
	const refund = fixture.handler();
	const app = fixture.instance({ probe });
	const other = fixture.instance({ probe });

	app.topic(fixture.topic);
	app.on(fixture.subscription("charge"), charge, {
		leaseMs: MIN_LEASE_MS,
	});
	app.on(fixture.subscription("refund"), refund);
	await app.start();
	await charging(fixture, other, charge);

	await emitUnderOwnIds(app, fixture.topic, CHARGES);
	await fixture.poll(
		"every charge parks after its retry",
		() => probe.parkedCalls.length === CHARGES.length,
		{
			afterMs: latestRetryStartMs({
				failedAttempt: 1,
				retryLatenessMs: fixture.retryLatenessMs,
			}),
		},
	);
	provider.repair();

	return { app, other, charge, refund };
}
