import { describe, expect, it } from "bun:test";

import { checkConfirmation } from "./confirmation-start-check";
import { replicationInfo } from "./test-support/replication-info";
import { unreachableReported } from "./test-support/unreachable-reported";

describe(checkConfirmation, () => {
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

	describe("when as many replicas follow the primary as it asks for", () => {
		it("starts silently", async () => {
			expect(
				await unreachableReported(2, replicationInfo("online", "online")),
			).toEqual([]);
		});
	});
});
