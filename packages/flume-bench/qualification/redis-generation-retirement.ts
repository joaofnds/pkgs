import assert from "node:assert/strict";
import { Topic, type TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal, GenerationCutover } from "@joaofnds/flume/operator";
import { type RedisAdminClient } from "@joaofnds/flume-redis";
import { RedisRetirementOperator } from "@joaofnds/flume-redis/operator";
import {
	type Endpoints,
	generationReclaim,
	type Position,
} from "./redis-generation-domain";
import { jobFrame } from "./redis-job-frame";

type Native = Awaited<ReturnType<Endpoints["open"]>>;
export async function exerciseRetirement(
	servers: Endpoints,
	journal: DeploymentJournal,
	cutover: GenerationCutover,
	manifest: TopologyManifest,
	old: Position,
	successor: Position,
	late?: Native,
) {
	return servers.run("primary", (primary) =>
		servers.run("replica", async (replica) => {
			const member = manifest.member(new Topic("orders"), { name: "billing" });
			let unknown = false,
				interleave = false,
				lateReadAttempts = 0;
			const maintenance: RedisAdminClient = {
				watch: (keys) => primary.watch(keys),
				unwatch: () => primary.unwatch(),
				multi: () => primary.multi(),
				sendCommand: async (args) => {
					const response = await primary.sendCommand(args);
					if (args[0] === "XPENDING" && args.at(-1) === "empty-consumer") {
						assert.deepEqual(response, []);
						if (unknown) throw new Error("lost pending observation");
						if (interleave) {
							interleave = false;
							assert.ok(late);
							await assert.rejects(
								late.sendCommand(["EXEC"]),
								/closed|offline|socket/i,
							);
							await assert.rejects(
								servers.run(
									"primary",
									(c) =>
										c.xReadGroup(old.group, "empty-consumer", {
											key: old.stream,
											id: ">",
										}),
									servers.identities.green.runtime,
								),
								/NOPERM/,
							);
							lateReadAttempts += 2;
						}
					}
					return response;
				},
			};
			const op = new RedisRetirementOperator(
				journal,
				cutover,
				{ writer: "primary", endpoints: { primary: maintenance, replica } },
				manifest,
				old.receipt,
				generationReclaim,
			);
			const retire = (consumer: string, rev = journal.status().revision) =>
				op.retireConsumer(member, consumer, "green", rev);
			const names = async () =>
				(await primary.xInfoConsumers(old.stream, old.group)).map(
					(row) => row.name,
				);
			if (!late) {
				await assert.rejects(
					retire("empty-consumer"),
					/no current successor activation receipt/,
				);
				assert.ok((await names()).includes("empty-consumer"));
				return;
			}
			assert.deepEqual(await retire("old-reader"), {
				state: "retained",
				route: "live",
				pending: "2-0",
			});
			assert.ok((await names()).includes("old-reader"));
			await primary.xAdd(old.replay, "2-0", {
				payload: jobFrame("pending"),
				replayId: "a".repeat(64),
			});
			await primary.xReadGroup(
				old.group,
				"replay-reader",
				{ key: old.replay, id: ">" },
				{ COUNT: 1 },
			);
			await servers.replication();
			assert.deepEqual(await retire("replay-reader"), {
				state: "retained",
				route: "replay",
				pending: "2-0",
			});
			assert.deepEqual(
				(await primary.xPendingRange(old.replay, old.group, "-", "+", 1)).map(
					(row) => [row.id, row.consumer],
				),
				[["2-0", "replay-reader"]],
			);
			const groupBefore = await primary.xInfoGroups(old.stream);
			assert.equal(groupBefore.length, 1);
			assert.equal(groupBefore[0].lag, 1);
			await primary.xGroupCreate(old.stream, "foreign-group", "$");
			try {
				await assert.rejects(retire("empty-consumer"), { reason: "refused" });
				assert.ok((await names()).includes("empty-consumer"));
			} finally {
				assert.equal(
					await primary.xGroupDestroy(old.stream, "foreign-group"),
					1,
				);
			}
			await primary.sendCommand(["WAIT", "1", "5000"]);
			// Deliberately restore one live successor's read permission on the retired replica.
			await replica.sendCommand([
				"ACL",
				"SETUSER",
				servers.identities.green.runtime.username,
				`(+xreadgroup ~${old.stream})`,
			]);
			await assert.rejects(retire("empty-consumer"), { reason: "refused" });
			await servers.enable("replica", "green", "runtime", successor);
			assert.ok((await names()).includes("empty-consumer"));
			const rev = journal.status().revision;
			unknown = true;
			await assert.rejects(
				retire("empty-consumer", rev),
				/lost pending observation/,
			);
			assert.ok((await names()).includes("empty-consumer"));
			unknown = false;
			interleave = true;
			assert.deepEqual(await retire("empty-consumer", rev), {
				state: "absent",
			});
			assert.equal(lateReadAttempts, 2);
			assert.ok(!(await names()).includes("empty-consumer"));
			assert.deepEqual(
				(await primary.xPendingRange(old.stream, old.group, "-", "+", 1)).map(
					(row) => [row.id, row.consumer],
				),
				[["2-0", "old-reader"]],
			);
			const [group] = await primary.xInfoGroups(old.stream);
			assert.equal(group.name, old.group);
			assert.equal(group.lag, 1);
			return {
				oldPending: group.pending,
				retainedPositions: [
					{ route: "live", id: "2-0" },
					{ route: "replay", id: "2-0" },
				],
				unread: group.lag,
				lateReadsRefused: lateReadAttempts,
				removedConsumer: "empty-consumer",
				unknownGroupRefused: true,
			};
		}),
	);
}
