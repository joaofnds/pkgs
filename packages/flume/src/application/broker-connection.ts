import { untilAborted } from "../mechanism/until-aborted";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { Broker } from "../ports/consumer";
import { RollbackFailedError } from "../ports/rollback-failed-error";

export async function whileConnected(
	broker: Broker,
	signal: AbortSignal,
	work: () => Promise<void>,
): Promise<void> {
	try {
		await broker.connect(signal);
		await untilAborted(work(), signal);
	} catch (failure) {
		await closeAfter(failure, broker, signal);
	}

	await broker.close(signal);
}

/** A close the signal cut short goes on by itself, and reporting it would hide the deadline or the stop that ended the call. */
export async function closeAfter(
	failure: unknown,
	broker: Broker,
	signal: AbortSignal,
): Promise<never> {
	try {
		await broker.close(signal);
	} catch (rollback) {
		if (!(rollback instanceof CloseIncompleteError))
			throw new RollbackFailedError({ failure, rollback });
	}

	throw failure;
}
