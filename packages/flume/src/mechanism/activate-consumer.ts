import { PreparedConsumer, RunningConsumer } from "../ports/consumer";
import { RollbackFailedError } from "../ports/rollback-failed-error";

export async function activateConsumer(
	prepared: PreparedConsumer,
): Promise<RunningConsumer> {
	try {
		await prepared.activate();
		return prepared;
	} catch (cause) {
		try {
			await prepared.stop();
		} catch (cleanup) {
			throw new RollbackFailedError({
				failure: cause,
				rollback: cleanup,
			});
		}
		throw cause;
	}
}
