import { checkConfirmation } from "../confirmation-start-check";
import { GuardedBrokerProbe } from "../guarded-broker-probe";
import { RecordingBrokerProbe } from "./recording-broker-probe";

export async function unreachableReported(
	replicas: number,
	info: string,
): Promise<readonly unknown[]> {
	const probe = new RecordingBrokerProbe();

	await checkConfirmation(
		{ info: async () => info, sendCommand: async () => 0 },
		{ replicas },
		new GuardedBrokerProbe(probe),
	);

	return probe.confirmUnreachableCalls;
}
