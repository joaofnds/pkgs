import { untilAborted } from "../mechanism/until-aborted";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { Broker } from "../ports/consumer";
import { RollbackFailedError } from "./rollback-failed-error";

/** Runs `work` over a connection that is open for it alone. */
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

/** Closes the broker of an operation that failed, and rejects with that failure, or with both where the close failed as well. */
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
