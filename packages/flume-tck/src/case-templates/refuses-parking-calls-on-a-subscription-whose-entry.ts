import { FakeProbe } from "@joaofnds/flume/testing";

import { assertClaim } from "../assert-claim";
import { ContractCase } from "../contract-case";
import { declines } from "../handlers/declines";
import { parkingCalls } from "../readings/parking-calls";
import { EntryChange } from "../record-entry";

export function refusesParkingCallsOnASubscriptionWhoseEntry(
	change: EntryChange,
	refusal: string,
): ContractCase {
	return async (fixture) => {
		const probe = new FakeProbe();
		const app = fixture.instance({ probe });

		app.topic(fixture.topic);
		app.on(fixture.subscription("charge"), fixture.handler(declines));
		await app.start();
		await app.emit(fixture.topic, 1);
		await fixture.poll(
			"the delivery is parked",
			() => probe.parkedCalls.length > 0,
		);
		await fixture.records.rewriteSubscription("charge", change);

		const calls = await parkingCalls(app, fixture.subscription("charge"));

		assertClaim({
			claim:
				"listing and redriving each refuse with the cause the subscription's entry gives, and its parked message stays parked",
			actual: { ...calls, parked: await fixture.parking.count("charge") },
			expected: { listed: refusal, redriven: refusal, parked: 1 },
		});
	};
}
