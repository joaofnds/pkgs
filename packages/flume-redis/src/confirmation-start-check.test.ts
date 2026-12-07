import { describe, expect, it } from "bun:test";
import { checkConfirmation } from "./confirmation-start-check";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

function replicationInfo(...states: string[]): string {
	return [
		"# Replication",
		"role:master",
		`connected_slaves:${states.length}`,
		...states.map(
			(state, index) =>
				`slave${index}:ip=10.0.0.${index},port=6379,state=${state},offset=0,lag=0`,
		),
		"",
	].join("\r\n");
}

async function unreachableReported(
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

describe(checkConfirmation, () => {
	it("starts silently when as many replicas follow the primary as it asks for", async () => {
		expect(
			await unreachableReported(2, replicationInfo("online", "online")),
		).toEqual([]);
	});

	it("warns that confirmation is unreachable while a replica is still on its first sync", async () => {
		expect(
			await unreachableReported(1, replicationInfo("wait_bgsave")),
		).toEqual([{ replicas: 1, connected: 0 }]);
	});

	it("counts only the replicas that follow the primary", async () => {
		expect(
			await unreachableReported(2, replicationInfo("online", "send_bulk")),
		).toEqual([{ replicas: 2, connected: 1 }]);
	});
});
