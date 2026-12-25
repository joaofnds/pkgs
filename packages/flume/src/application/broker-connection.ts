import { untilAborted } from "../mechanism/until-aborted";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { Broker } from "../ports/consumer";
import { RollbackFailedError } from "../ports/rollback-failed-error";
import { DeadlineExceededError } from "./deadline-exceeded-error";

export async function whileConnected(
	broker: Broker,
	signal: AbortSignal,
	work: () => Promise<void>,
): Promise<void> {
	try {
		await broker.connect(signal);
		await untilAborted(work(), signal);
	} catch (failure) {
		await throwAfterClosing(failure, broker, signal);
	}
	await broker.close(signal);
}

export async function throwAfterClosing(
	failure: unknown,
	broker: Broker,
	signal: AbortSignal,
): Promise<never> {
	const explained =
		failure instanceof DeadlineExceededError
			? failure.causedBy(broker.dialFailure)
			: failure;

	try {
		await broker.close(signal);
	} catch (rollback) {
		if (!(rollback instanceof CloseIncompleteError)) {
			throw new RollbackFailedError({ failure: explained, rollback });
		}
	}

	throw explained;
}
