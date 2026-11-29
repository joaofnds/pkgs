import assert from "node:assert/strict";
import { FaultProxy } from "@joaofnds/flume-test-support";
import type { JetStreamManager } from "@nats-io/jetstream";
import { natsAdmin } from "../benchmark/bench-endpoints";
import type { Deployment } from "../benchmark/bench-topology";
import { eventually } from "./local-broker-lab";
import { bounded } from "./workload-fleet";
import { workloadFrame } from "./workload-frame";
import type { Inputs } from "./workload-inputs";
import { type NativeRecord, openOracle } from "./workload-oracle";

export async function readReplicatedDurable(
	manager: JetStreamManager,
	stream: string,
	durable: string,
	floor: number | undefined,
	nodes: readonly string[],
) {
	return eventually(async () => {
		const info = await manager.consumers.info(stream, durable);
		const cluster = info.cluster;
		assert.ok(cluster?.leader && nodes.includes(cluster.leader));
		const currentFollowers = (cluster.replicas ?? [])
			.filter((peer) => peer.current && !peer.offline)
			.map((peer) => peer.name)
			.sort();
		assert.deepEqual([cluster.leader, ...currentFollowers].sort(), nodes);
		assert.equal(info.stream_name, stream);
		assert.equal(info.name, durable);
		if (floor !== undefined) {
			assert.equal(info.ack_floor.stream_seq, floor);
			assert.equal(info.num_pending, 0);
			assert.equal(info.num_ack_pending, 0);
		}
		return {
			stream: info.stream_name,
			durable: info.name,
			leader: cluster.leader,
			currentFollowers,
			floor: info.ack_floor.stream_seq,
			pending: info.num_pending,
			ackPending: info.num_ack_pending,
		};
	});
}

/** Reread the complete cohort from the surviving quorum, independent of pre-cut observations. */
export async function readSurvivingWorkload(
	deployment: Deployment,
	server: string,
	expected: readonly NativeRecord[],
	inputs: Inputs,
	exerciseReadFailure: boolean,
) {
	using proxy = exerciseReadFailure
		? await FaultProxy.start(`nats://${server}`)
		: undefined;
	let decoded = 0;
	const oracle = await openOracle(
		deployment,
		false,
		(data) => {
			const frame = workloadFrame(data, inputs);
			decoded++;
			return frame;
		},
		{ ...natsAdmin, servers: proxy?.url ?? server },
	);
	try {
		let completedBeforeReadFailure: number | undefined;
		if (proxy) {
			assert.ok(expected.length >= 9);
			const ninth = bounded(
				proxy.stallOn('{"seq":9}'),
				10000,
				"ninth JetStream GET never reached the wire",
			);
			try {
				await Promise.all([
					ninth.then(() => {
						completedBeforeReadFailure = decoded;
					}),
					assert.rejects(oracle.sample(), { name: "TimeoutError" }),
				]);
				assert.equal(completedBeforeReadFailure, 8);
			} finally {
				proxy.resume();
			}
		}
		const rows: NativeRecord[] = [];
		while (rows.length < expected.length) {
			const page = await eventually(() => oracle.sample());
			assert.equal(page.records, expected.length);
			assert.ok(page.added.length > 0, "gap in surviving live stream");
			rows.push(...page.added);
		}
		assert.deepEqual(
			rows,
			expected,
			"surviving positions changed across leader loss",
		);
		return {
			rows,
			...(completedBeforeReadFailure !== undefined && {
				readRetry: {
					completedBeforeReadFailure,
					firstRetriedPosition: rows[0].position,
					verifiedThrough: rows.at(-1)?.position,
				},
			}),
		};
	} finally {
		await oracle.close();
	}
}
