import { MAX_PUBLISH_DEADLINE_MS } from "@joaofnds/flume";
import { FakeBroker, FakeClock } from "@joaofnds/flume/testing";

import { LedgerEmission } from "../src/ledger-emission";
import { LedgerInstance } from "../src/ledger-instance";

export async function emitPastDeadline(
	app: LedgerInstance & { readonly broker: FakeBroker },
	emission: LedgerEmission,
	clock: FakeClock,
): Promise<{ readonly settled: Promise<void> }> {
	app.broker.holdPublishes();

	const settled = app.emit(emission);

	settled.catch(() => {});
	await app.broker.publishesHeld(1);
	clock.advance(MAX_PUBLISH_DEADLINE_MS);

	return { settled };
}
