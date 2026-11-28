import { ManifestSubscription, Topic, TopologyManifest } from "@joaofnds/flume";
import {
	ConsumerInfo,
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamManager,
	StreamInfo,
} from "@nats-io/jetstream";
import { durableAddressFor } from "./nats-address";
import { NatsDeclaration } from "./nats-declaration";
import {
	NatsConsumerReceipt,
	NatsEnrollmentIntent,
	NatsStreamReceipt,
} from "./nats-topology";
import {
	NatsTopologyOptions,
	validateDurable,
	validateStream,
} from "./nats-topology-profile";
/** The operator persists an enrollment intent before submitting its create request. */
export class NatsTopologyAdmin {
	private readonly declaration: NatsDeclaration;
	constructor(
		private readonly jsm: JetStreamManager,
		manifest: TopologyManifest,
		options: NatsTopologyOptions = {},
	) {
		this.declaration = new NatsDeclaration(manifest, options);
	}

	async createStream(
		topic: Topic,
		operationId: string,
	): Promise<NatsStreamReceipt> {
		const expected = this.declaration.streamDefinition(topic, operationId);
		let info: StreamInfo;
		try {
			info = await this.jsm.streams.info(expected.name);
		} catch (cause) {
			if (!(
				cause instanceof JetStreamApiError &&
				cause.code === JetStreamApiCodes.StreamNotFound
			))
				throw cause;
			info = await this.jsm.streams.add(expected);
		}
		validateStream(info.config, expected);
		return { stream: expected.name, operationId, created: info.created };
	}

	requireMember(member: ManifestSubscription): void {
		this.declaration.requireMember(member);
	}

	async enrollmentIntent(
		member: ManifestSubscription,
		stream: NatsStreamReceipt,
		operationId: string,
	): Promise<NatsEnrollmentIntent> {
		this.requireMember(member);
		const info = await this.declaration.verifyStream(
			this.jsm,
			member.topic,
			stream,
		);
		const { durable } = durableAddressFor(
			member,
			this.declaration.manifest.generation,
			member.instanceId,
		);
		const startSequence =
			member.startFrom === "new" || info.state.messages === 0
				? info.state.last_seq + 1
				: info.state.first_seq;
		const intent = { stream, durable, operationId, startSequence };
		this.declaration.consumerDefinition(member, intent);
		return intent;
	}

	async createConsumer(
		member: ManifestSubscription,
		intent: NatsEnrollmentIntent,
	): Promise<NatsConsumerReceipt> {
		const expected = this.declaration.consumerDefinition(member, intent);
		await this.declaration.verifyStream(this.jsm, member.topic, intent.stream);
		let info: ConsumerInfo;
		try {
			info = await this.jsm.consumers.info(
				intent.stream.stream,
				intent.durable,
			);
		} catch (cause) {
			if (!(
				cause instanceof JetStreamApiError &&
				cause.code === JetStreamApiCodes.ConsumerNotFound
			))
				throw cause;
			info = await this.jsm.consumers.add(intent.stream.stream, expected);
		}
		validateDurable(info.config, expected);
		return { ...intent, created: info.created };
	}
}
