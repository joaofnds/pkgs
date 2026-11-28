import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BroadcastGrant } from "../domain/broadcast-grant";
import { TopologyManifest } from "../domain/topology-manifest";
import {
	BroadcastClaimStore,
	BroadcastCredentialFence,
	BroadcastGrantOperator,
} from "./broadcast-grant-operator";
import { DeploymentJournal } from "./deployment-journal";

it("retries the same issuance after a lost install response and admits its successor only after both endpoints retire the predecessor", async () => {
	const scratch = mkdtempSync(join(tmpdir(), "flume-issuance-"));
	try {
		const directory = join(scratch, "cache");
		const journal = DeploymentJournal.create(directory, "cache");
		const manifest = new TopologyManifest({
			generation: "blue",
			topics: [
				{
					name: "updates",
					subscriptions: [
						{ name: "copy", delivery: "broadcast", instanceId: "west" },
					],
				},
			],
		});
		const member = manifest.topics[0].subscriptions[0];
		const endpoints = ["one", "two"];
		let observed = endpoints;
		let head: BroadcastGrant | null = null;
		let loseReply = true;
		const credentials: BroadcastCredentialFence<BroadcastGrant> = {
			inventory: async () => ({
				endpoints,
				receipt: "pinned process inventory",
			}),
			retire: async () => {},
			verify: async () => ({
				endpoints: observed,
				receipt: "revoked principals",
			}),
		};
		const store: BroadcastClaimStore<BroadcastGrant> = {
			install: async (_member, next, prior) => {
				if (head?.issuanceId === next.issuanceId) return head;
				expect(prior).toEqual(head);
				head = next;
				if (loseReply) {
					loseReply = false;
					throw new Error("lost install acknowledgement");
				}
				return head;
			},
			verify: async (_member, grant) => {
				expect<BroadcastGrant | null>(grant).toEqual(head);
			},
		};
		const operator = () =>
			new BroadcastGrantOperator(
				DeploymentJournal.open(directory, "cache"),
				manifest,
				store,
				credentials,
			);
		await expect(operator().issue(member, "process-a", 0)).rejects.toThrow(
			/lost install/,
		);
		await expect(operator().issue(member, "process-b", 0)).rejects.toThrow(
			/pending/,
		);
		const first = await operator().issue(member, "process-a", 0);

		observed = endpoints.slice(0, 1);
		await expect(operator().issue(member, "process-b", 1)).rejects.toThrow(
			/eligible endpoint/,
		);
		expect<BroadcastGrant | null>(head).toEqual(first);
		observed = endpoints;
		const second = await operator().issue(member, "process-b", 1);

		expect(second.issuanceId).not.toBe(first.issuanceId);
		expect(second.member).toBe(first.member);
		expect(journal.status().revision).toBe(2);
		await expect(operator().issue(member, "process-a", 0)).rejects.toThrow(
			/stale/,
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});
