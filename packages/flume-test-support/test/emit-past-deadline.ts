import { MAX_PUBLISH_DEADLINE_MS } from "@joaofnds/flume";
import { FakeBroker, FakeClock } from "@joaofnds/flume/testing";
import {
	LedgerEmission,
	LedgerEmitOptions,
	LedgerInstance,
} from "../src/delivery-ledger";

/** Emits through `app`, holds the publish at its broker past the deadline, and returns once the emit has failed for it. */
export async function emitPastDeadline(
	app: LedgerInstance & { readonly broker: FakeBroker },
	emission: LedgerEmission,
	clock: FakeClock,
	options: LedgerEmitOptions = {},
): Promise<{ readonly settled: Promise<void> }> {
	app.broker.holdPublishes();
	const settled = app.emit(emission, options);
	settled.catch(() => {});
	await app.broker.publishesHeld(1);
	clock.advance(MAX_PUBLISH_DEADLINE_MS);
	return { settled };
}
