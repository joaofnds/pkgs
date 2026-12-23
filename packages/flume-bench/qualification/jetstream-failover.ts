import assert from "node:assert/strict";
import { LocalBrokerLab } from "./local-broker-lab";
import {
	NATS_NODES,
	ReplicatedJetStream,
	StoredJob,
} from "./replicated-jet-stream";

const WITHOUT_QUORUM = "without-quorum";

export async function jetStreamFailover(lab: LocalBrokerLab) {
	await using jobs = await ReplicatedJetStream.create(lab);
	const first = await jobs.publish("before-fault");

	await jobs.settle([first.seq]);

	const leader = await jobs.leaderOnceReplicated(first);
	const [survivor, minority] = NATS_NODES.filter((node) => node !== leader);

	const { second, electedWriteMs } = await writeAfterElection(jobs, {
		leader,
		first,
	});

	await jobs.kill(survivor);
	await jobs.requireRefusedWithoutQuorum(minority, WITHOUT_QUORUM);

	const { durableAckFloor, restoredConsumerMs } = await restore(jobs, {
		nodes: [leader, survivor],
		confirmed: [first, second],
	});

	assert.equal(durableAckFloor, first.seq);

	const recoveredUnknown = await jobs.storedAfter(second.seq, WITHOUT_QUORUM);
	const resumed = await jobs.publish("after-restoration");

	await jobs.settle([second.seq, ...recoveredUnknown, resumed.seq]);

	const settled = await jobs.position();

	assert.equal(settled.ack_floor.stream_seq, resumed.seq);

	return {
		settings: await settingsOf(jobs),
		leader,
		restoredAckFloor: settled.ack_floor.stream_seq,
		recoveredUnknown,
		durableAckFloor,
		restoredConsumerMs,
		confirmed: [first.seq, second.seq],
		missingAfterRestart: 0,
		quorumLossOutcome: "unconfirmed",
		electedWriteMs,
	};
}

async function writeAfterElection(
	jobs: ReplicatedJetStream,
	{ leader, first }: { readonly leader: string; readonly first: StoredJob },
): Promise<{ second: StoredJob; electedWriteMs: number }> {
	const killedAt = performance.now();

	await jobs.kill(leader);
	await jobs.eventually(() => jobs.requireHeld(first));

	const second = await jobs.publish("after-election");

	return {
		second,
		electedWriteMs: Math.ceil(performance.now() - killedAt),
	};
}

async function restore(
	jobs: ReplicatedJetStream,
	{
		nodes,
		confirmed,
	}: {
		readonly nodes: readonly string[];
		readonly confirmed: readonly StoredJob[];
	},
): Promise<{ durableAckFloor: number; restoredConsumerMs: number }> {
	const startedAt = performance.now();

	await jobs.start(...nodes);
	await jobs.streamOnceReplicated(confirmed);

	const position = await jobs.positionOnceReplicated();

	return {
		durableAckFloor: position.ack_floor.stream_seq,
		restoredConsumerMs: Math.ceil(performance.now() - startedAt),
	};
}

async function settingsOf(jobs: ReplicatedJetStream) {
	const { config: stream } = await jobs.stream();
	const { config: consumer } = await jobs.position();

	return {
		replicas: stream.num_replicas,
		storage: stream.storage,
		discard: stream.discard,
		maxBytes: stream.max_bytes,
		ackPolicy: consumer.ack_policy,
		durableReplicas: consumer.num_replicas,
	};
}
