import { Topic, TopologyMismatchError } from "@joaofnds/flume";
import {
	DeploymentJournal,
	SettlementEvidenceReads,
} from "@joaofnds/flume/operator";
import { JetStreamManager } from "@nats-io/jetstream";
import {
	NatsPurgeIntent,
	NatsRetention,
	NatsSettlementEvidence,
} from "./nats-retention";
import { NatsTopology } from "./nats-topology";

export class NatsRetentionOperator {
	private readonly reads: SettlementEvidenceReads;

	constructor(
		private readonly journal: DeploymentJournal,
		private readonly jsm: JetStreamManager,
		private readonly topology: NatsTopology,
		private readonly evidence: NatsSettlementEvidence,
	) {
		this.reads = journal.settlementEvidenceReads(evidence);
	}

	purgeReplay(parking: Topic, expectedRevision: number) {
		return this.purgeRoute(parking, expectedRevision, "replay");
	}

	purge(topic: Topic, expectedRevision: number) {
		return this.purgeRoute(topic, expectedRevision);
	}

	private async purgeRoute(
		topic: Topic,
		expectedRevision: number,
		replay?: "replay",
	): Promise<{ through: number }> {
		const read = this.reads.budget();
		const retention = new NatsRetention(this.jsm, this.topology, {
			confirmedThrough: (range) =>
				read((signal) => this.evidence.confirmedThrough(range, signal)),
		});
		const stream = this.topology.streamReceipt(topic, replay);
		const target = stream.stream;
		const manifest = this.topology.manifest;
		const verifyAuthority = () => {
			const saved = this.journal.receipt("nats.stream", target);
			if (
				!saved ||
				JSON.parse(saved).operationId !== stream.operationId ||
				JSON.parse(saved).created !== stream.created
			)
				throw new TopologyMismatchError(
					"nats.retention.stream",
					"a stream registered by this deployment operator",
				);
			for (const member of manifest.partition(topic).subscriptions) {
				if (replay && !member.parking.equals(topic)) continue;
				const receipt = this.topology.consumerReceipt(member, replay);
				const key = JSON.stringify([target, receipt.durable]);
				const durable = this.journal.receipt("nats.consumer", key);
				if (
					!durable ||
					JSON.parse(durable).operationId !== receipt.operationId ||
					JSON.parse(durable).created !== receipt.created
				)
					throw new TopologyMismatchError(
						"nats.retention.consumer",
						"a durable registered by this deployment operator",
					);
			}
		};
		const submit = async (saved: string) => {
			verifyAuthority();
			const intent: NatsPurgeIntent = JSON.parse(saved);
			return JSON.stringify(await retention.purge(intent));
		};
		const result = await this.journal.execute(
			{
				kind: "nats.purge",
				target,
				contract: manifest.revision,
				expectedRevision,
			},
			{
				capture: async () => {
					verifyAuthority();
					return JSON.stringify(
						replay
							? await retention.inspectReplayPurge(topic, expectedRevision)
							: await retention.inspectPurge(topic, expectedRevision),
					);
				},
				apply: submit,
				reconcile: submit,
			},
		);
		return JSON.parse(result);
	}
}
