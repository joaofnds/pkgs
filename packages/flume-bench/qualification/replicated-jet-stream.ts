import assert from "node:assert/strict";
import {
	AckPolicy,
	Consumer,
	ConsumerInfo,
	DiscardPolicy,
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
	StorageType,
	StreamInfo,
} from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { eventually } from "./eventually";
import { LocalBrokerLab } from "./local-broker-lab";

export const NATS_NODES: readonly string[] = ["nats-a", "nats-b", "nats-c"];

const STREAM = "JOBS";
const SUBJECT = "fixture.jobs";
const DURABLE = "workers";
const FOLLOWERS = NATS_NODES.length - 1;

export interface StoredJob {
	readonly seq: number;
	readonly value: string;
}

export class ReplicatedJetStream implements AsyncDisposable {
	private readonly client: JetStreamClient;

	private constructor(
		private readonly lab: LocalBrokerLab,
		private readonly connection: NatsConnection,
		private readonly admin: JetStreamManager,
	) {
		this.client = jetstream(connection);
	}

	static async create(lab: LocalBrokerLab): Promise<ReplicatedJetStream> {
		const connection = await connect({
			servers: await Promise.all(
				NATS_NODES.map((node) => lab.compose("port", node, "4222")),
			),
			user: "operator",
			pass: lab.password,
			ignoreClusterUpdates: true,
			reconnectTimeWait: 100,
			timeout: 2000,
		});

		try {
			const admin = await eventually(
				() => jetstreamManager(connection, { timeout: 1000 }),
				lab.interrupted,
			);
			const jobs = new ReplicatedJetStream(lab, connection, admin);

			await jobs.declare();

			return jobs;
		} catch (error) {
			await connection.close();
			throw error;
		}
	}

	async publish(value: string): Promise<StoredJob> {
		const { seq } = await this.client.publish(SUBJECT, value, {
			timeout: 3000,
		});

		return { seq, value };
	}

	async requireRefusedWithoutQuorum({
		node,
		value,
	}: {
		readonly node: string;
		readonly value: string;
	}): Promise<void> {
		const isolated = await connect({
			servers: await this.lab.compose("port", node, "4222"),
			user: "operator",
			pass: this.lab.password,
			reconnect: false,
		});

		try {
			await isolated.flush();
			await assert.rejects(
				jetstream(isolated).publish(SUBJECT, value, { timeout: 1000 }),
			);
			await isolated.flush();
		} finally {
			await isolated.close();
		}
	}

	async settle(sequences: readonly number[]): Promise<void> {
		const consumer = await this.consumer();

		for (const seq of sequences) {
			const message = await consumer.next({ expires: 3000 });

			assert.ok(message);
			assert.equal(message.seq, seq);
			assert.equal(await message.ackAck({ timeout: 2000 }), true);
		}
	}

	async requireHeld({ seq, value }: StoredJob): Promise<void> {
		const message = await this.admin.streams.getMessage(STREAM, { seq });

		assert.equal(message?.string(), value);
	}

	async storedAfter(seq: number, value: string): Promise<number[]> {
		const { state } = await this.stream();
		const later = Array.from(
			{ length: state.last_seq - seq },
			(_, index) => seq + index + 1,
		);

		for (const stored of later) await this.requireHeld({ seq: stored, value });

		return later;
	}

	async leaderOnceReplicated(settled: StoredJob): Promise<string> {
		return this.eventually(async () => {
			const { cluster } = await this.stream();
			const position = await this.position();
			const leader = replicatedLeader(cluster);

			assert.equal(position.ack_floor.stream_seq, settled.seq);
			requireEveryFollowerCurrent(position.cluster);

			return leader;
		});
	}

	async streamOnceReplicated(jobs: readonly StoredJob[]): Promise<void> {
		await this.eventually(async () => {
			for (const job of jobs) await this.requireHeld(job);

			requireEveryFollowerCurrent((await this.stream()).cluster);
		});
	}

	async positionOnceReplicated(): Promise<ConsumerInfo> {
		return this.eventually(async () => {
			const position = await this.position();

			assert.ok(replicatedLeader(position.cluster));

			return position;
		});
	}

	stream(): Promise<StreamInfo> {
		return this.admin.streams.info(STREAM);
	}

	position(): Promise<ConsumerInfo> {
		return this.admin.consumers.info(STREAM, DURABLE);
	}

	async kill(node: string): Promise<void> {
		await this.lab.compose("kill", "-s", "SIGKILL", node);
	}

	async start(...nodes: string[]): Promise<void> {
		await this.lab.compose("start", ...nodes);
	}

	eventually<T>(observation: () => Promise<T>): Promise<T> {
		return eventually(observation, this.lab.interrupted);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.connection.close();
	}

	private async declare(): Promise<void> {
		await this.eventually(() =>
			this.admin.streams.add({
				name: STREAM,
				subjects: [SUBJECT],
				num_replicas: NATS_NODES.length,
				storage: StorageType.File,
				discard: DiscardPolicy.New,
				max_bytes: 1_048_576,
			}),
		);
		await this.eventually(() =>
			this.admin.consumers.add(STREAM, {
				durable_name: DURABLE,
				ack_policy: AckPolicy.Explicit,
				num_replicas: NATS_NODES.length,
			}),
		);
	}

	private consumer(): Promise<Consumer> {
		return this.client.consumers.get(STREAM, DURABLE);
	}
}

function replicatedLeader(cluster: StreamInfo["cluster"]): string {
	assert.ok(cluster?.leader && NATS_NODES.includes(cluster.leader));
	requireEveryFollowerCurrent(cluster);

	return cluster.leader;
}

function requireEveryFollowerCurrent(cluster: StreamInfo["cluster"]): void {
	assert.equal(
		cluster?.replicas?.filter(({ current }) => current).length,
		FOLLOWERS,
	);
}
