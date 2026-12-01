import {
	ConsoleProbeLogger,
	InvalidFlumeConfigurationError,
	ProbeLogger,
	Topic,
	TopologyMismatchError,
} from "@joaofnds/flume";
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
import {
	NatsStreamPressure,
	streamLevel,
	streamPressure,
} from "./nats-stream-pressure";
import { NatsTopology } from "./nats-topology";

export interface NatsRetentionOperatorOptions {
	readonly logger?: ProbeLogger;
	/** The fraction of the live stream's max_bytes at which `pressure` reports. */
	readonly pressureThreshold?: number;
}

export class NatsRetentionOperator {
	private readonly reads: SettlementEvidenceReads;
	private readonly logger: ProbeLogger;
	private readonly threshold: number;

	constructor(
		private readonly journal: DeploymentJournal,
		private readonly jsm: JetStreamManager,
		private readonly topology: NatsTopology,
		private readonly evidence: NatsSettlementEvidence,
		options: NatsRetentionOperatorOptions = {},
	) {
		this.reads = journal.settlementEvidenceReads(evidence);
		this.logger = options.logger ?? new ConsoleProbeLogger();
		this.threshold = options.pressureThreshold ?? 0.75;
		if (!(this.threshold > 0 && this.threshold < 1))
			throw new InvalidFlumeConfigurationError(
				"nats.retention.pressureThreshold",
				"a fraction above 0 and below 1",
			);
	}

	/** Reads the live stream and the purge a call made now would apply, without
	 * applying it, and logs one error line when the stream is at or above the
	 * threshold. */
	async pressure(topic: Topic): Promise<NatsStreamPressure> {
		const observation = await this.retention()
			.inspectPressure(topic, this.journal.status().revision)
			.catch(async (error: unknown) => {
				await this.reportUnobserved(topic, error);
				throw error;
			});
		const subscriptions = new Map(
			this.topology.manifest
				.partition(topic)
				.subscriptions.map((member) => [
					this.topology.consumerReceipt(member).durable,
					member.name,
				]),
		);
		const pressure = streamPressure({
			observation,
			subscriptions,
			threshold: this.threshold,
		});
		if (pressure.high)
			await this.logger.error("flume.retention.stream_pressure", {
				...pressure,
				threshold: this.threshold,
			});
		return pressure;
	}

	private async reportUnobserved(topic: Topic, error: unknown) {
		const info = await this.topology
			.inspectStream(this.jsm, topic)
			.catch(() => undefined);
		if (!info) return;

		const level = streamLevel({
			stream: info.config.name,
			state: info.state,
			maxBytes: info.config.max_bytes,
			threshold: this.threshold,
		});
		if (level.high)
			await this.logger.error("flume.retention.stream_pressure", {
				...level,
				threshold: this.threshold,
				error: error instanceof Error ? error.message : String(error),
			});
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
		const retention = this.retention();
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

	private retention() {
		const read = this.reads.budget();
		return new NatsRetention(this.jsm, this.topology, {
			confirmedThrough: (range) =>
				read((signal) => this.evidence.confirmedThrough(range, signal)),
		});
	}
}
