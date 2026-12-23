import assert from "node:assert/strict";
import {
	AckPolicy,
	DiscardPolicy,
	jetstream,
	jetstreamManager,
	StorageType,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { eventually, LocalBrokerLab } from "./local-broker-lab";

const natsNodes = ["nats-a", "nats-b", "nats-c"];

export async function jetStreamFailover(lab: LocalBrokerLab) {
	const servers = await Promise.all(
		natsNodes.map((node) => lab.compose("port", node, "4222")),
	);
	const connection = await connect({
		servers,
		user: "operator",
		pass: lab.password,
		ignoreClusterUpdates: true,
		reconnectTimeWait: 100,
		timeout: 2000,
	});

	try {
		const admin = await eventually(() =>
			jetstreamManager(connection, { timeout: 1000 }),
		);
		const client = jetstream(connection);
		const name = "JOBS";
		const subject = "fixture.jobs";

		await eventually(() =>
			admin.streams.add({
				name,
				subjects: [subject],
				num_replicas: 3,
				storage: StorageType.File,
				discard: DiscardPolicy.New,
				max_bytes: 1_048_576,
			}),
		);
		const durable = "workers";

		await eventually(() =>
			admin.consumers.add(name, {
				durable_name: durable,
				ack_policy: AckPolicy.Explicit,
				num_replicas: 3,
			}),
		);
		const first = await client.publish(subject, "before-fault", {
			timeout: 2000,
		});
		const consumer = await client.consumers.get(name, durable);
		const delivery = await consumer.next({ expires: 2000 });

		assert.ok(delivery);
		assert.equal(delivery.seq, first.seq);
		assert.equal(await delivery.ackAck({ timeout: 2000 }), true);
		const leader = await eventually(async () => {
			const { cluster } = await admin.streams.info(name);

			assert.ok(cluster?.leader && natsNodes.includes(cluster.leader));
			assert.equal(cluster.replicas?.filter((node) => node.current).length, 2);
			const position = await admin.consumers.info(name, durable);

			assert.equal(position.ack_floor.stream_seq, first.seq);
			assert.equal(
				position.cluster?.replicas?.filter((node) => node.current).length,
				2,
			);

			return cluster.leader;
		});
		const trigger = performance.now();

		await lab.compose("kill", "-s", "SIGKILL", leader);
		await eventually(async () => {
			assert.equal(
				(await admin.streams.getMessage(name, { seq: first.seq }))?.string(),
				"before-fault",
			);
		});
		const second = await client.publish(subject, "after-election", {
			timeout: 3000,
		});
		const electedWriteMs = Math.ceil(performance.now() - trigger);
		const survivor = natsNodes.find((node) => node !== leader);

		assert.ok(survivor);
		await lab.compose("kill", "-s", "SIGKILL", survivor);
		const minority = natsNodes.find(
			(node) => node !== leader && node !== survivor,
		);

		assert.ok(minority);
		const isolated = await connect({
			servers: await lab.compose("port", minority, "4222"),
			user: "operator",
			pass: lab.password,
			reconnect: false,
		});

		try {
			await isolated.flush();
			await assert.rejects(
				jetstream(isolated).publish(subject, "without-quorum", {
					timeout: 1000,
				}),
			);
			await isolated.flush();
		} finally {
			await isolated.close();
		}
		const restoreTrigger = performance.now();

		await lab.compose("start", leader, survivor);
		await eventually(async () => {
			for (const [seq, value] of [
				[first.seq, "before-fault"],
				[second.seq, "after-election"],
			] as const) {
				assert.equal(
					(await admin.streams.getMessage(name, { seq }))?.string(),
					value,
				);
			}
			const { cluster } = await admin.streams.info(name);

			assert.equal(cluster?.replicas?.filter((node) => node.current).length, 2);
		});
		const position = await eventually(async () => {
			const consumer = await admin.consumers.info(name, durable);

			assert.ok(
				consumer.cluster?.leader && natsNodes.includes(consumer.cluster.leader),
			);
			assert.equal(
				consumer.cluster.replicas?.filter((node) => node.current).length,
				2,
			);

			return consumer;
		});
		const restoredConsumerMs = Math.ceil(performance.now() - restoreTrigger);

		assert.equal(position.ack_floor.stream_seq, first.seq);
		const { state, config } = await admin.streams.info(name);
		const recoveredUnknown: number[] = [];

		for (let seq = second.seq + 1; seq <= state.last_seq; seq++) {
			assert.equal(
				(await admin.streams.getMessage(name, { seq }))?.string(),
				"without-quorum",
			);
			recoveredUnknown.push(seq);
		}
		const resumed = await client.publish(subject, "after-restoration", {
			timeout: 3000,
		});
		const restored = await client.consumers.get(name, durable);

		for (const expected of [second.seq, ...recoveredUnknown, resumed.seq]) {
			const message = await restored.next({ expires: 3000 });

			assert.ok(message);
			assert.equal(message.seq, expected);
			assert.equal(await message.ackAck({ timeout: 2000 }), true);
		}
		const settled = await admin.consumers.info(name, durable);

		assert.equal(settled.ack_floor.stream_seq, resumed.seq);

		return {
			settings: {
				replicas: config.num_replicas,
				storage: config.storage,
				discard: config.discard,
				maxBytes: config.max_bytes,
				ackPolicy: settled.config.ack_policy,
				durableReplicas: settled.config.num_replicas,
			},
			leader,
			restoredAckFloor: settled.ack_floor.stream_seq,
			recoveredUnknown,
			durableAckFloor: position.ack_floor.stream_seq,
			restoredConsumerMs,
			confirmed: [first.seq, second.seq],
			missingAfterRestart: 0,
			quorumLossOutcome: "unconfirmed",
			electedWriteMs,
		};
	} finally {
		await connection.close();
	}
}
