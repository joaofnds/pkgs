import assert from "node:assert/strict";
import { createClient } from "redis";
import { eventually } from "../qualification/eventually";
import { LocalBrokerLab } from "../qualification/local-broker-lab";

export async function untilReplicated(
	lab: LocalBrokerLab,
	primary: string,
): Promise<void> {
	const admin = createClient({
		url: `redis://${primary}`,
		password: lab.password,
		RESP: 2,
		socket: {
			connectTimeout: 1000,
			reconnectStrategy: (attempt) => (attempt < 10 ? 100 : false),
		},
	});

	admin.on("error", () => {});

	try {
		await admin.connect();
		await eventually(async () => {
			assert.match(
				await admin.info("replication"),
				/^slave0:.*state=online(?:,|$)/m,
			);
		}, lab.interrupted);
	} finally {
		if (admin.isOpen) await admin.close();
	}
}
