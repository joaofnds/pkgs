import { FakeProbe } from "@joaofnds/flume/testing";

import { assertClaim } from "../assert-claim";
import { ContractCase } from "../contract-case";
import { EVERY_PARKED } from "../every-parked";
import { parkedWithBody } from "../readings/parked-with-body";

export function parksWithoutRunning(props: {
	readonly frame: () => Uint8Array;
	readonly cause: string;
	readonly body: () => Uint8Array;
}): ContractCase {
	return async (fixture) => {
		const probe = new FakeProbe();
		const app = fixture.instance({ probe });
		const handler = fixture.handler();

		app.topic(fixture.topic);
		app.on(fixture.subscription("charge"), handler);
		await app.start();

		await fixture.resources.publish(props.frame());
		await fixture.poll(
			"the delivery is parked",
			() => probe.parkedCalls.length > 0,
		);

		const parked = await app.parked(
			fixture.subscription("charge"),
			EVERY_PARKED,
		);

		assertClaim({
			claim:
				"the delivery parks once with its cause and the bytes it arrived with, and its handler never runs",
			actual: {
				runs: handler.events.items.length,
				parked: parked.map((message) => parkedWithBody(message, props.body())),
			},
			expected: { runs: 0, parked: [[props.cause, 1, true]] },
		});
	};
}
