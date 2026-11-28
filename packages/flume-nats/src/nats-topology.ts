import {
	ConsumerBindingError,
	ManifestSubscription,
	Topic,
	TopologyManifest,
	validateAddressPart,
} from "@joaofnds/flume";
import { ConsumerInfo, JetStreamManager } from "@nats-io/jetstream";
import { addressFor, durableAddressFor } from "./nats-address";
import { Inspector, NatsDeclaration } from "./nats-declaration";
import { natsMemberWitnessAddress } from "./nats-member-witness";
import {
	NatsTopologyOptions,
	NatsTopologyProfile,
	requireMatch,
	validateDurable,
} from "./nats-topology-profile";
export interface NatsStreamReceipt {
	readonly stream: string;
	readonly operationId: string;
	readonly created: string;
}
export interface NatsEnrollmentIntent {
	readonly stream: NatsStreamReceipt;
	readonly durable: string;
	readonly operationId: string;
	readonly startSequence: number;
}
export interface NatsConsumerReceipt extends NatsEnrollmentIntent {
	readonly created: string;
}
export interface NatsRegistration {
	readonly authority?: string;
	readonly streams: readonly NatsStreamReceipt[];
	readonly consumers: readonly NatsConsumerReceipt[];
}
/** An immutable, read-only view of the authority's committed receipts. */
export class NatsTopology {
	readonly authority?: string;
	readonly #declaration: NatsDeclaration;
	readonly profile: NatsTopologyProfile;
	readonly #streams = new Map<string, NatsStreamReceipt>();
	readonly #consumers = new Map<string, NatsConsumerReceipt>();
	constructor(
		readonly manifest: TopologyManifest,
		registration: NatsRegistration,
		options: NatsTopologyOptions = {},
	) {
		this.#declaration = new NatsDeclaration(manifest, options);
		this.profile = this.#declaration.profile;
		this.authority = registration.authority;
		if (this.authority !== undefined)
			validateAddressPart(this.authority, "nats.topology.authority");
		for (const { stream, operationId, created } of registration.streams) {
			requireMatch(!this.#streams.has(stream), "stream.duplicate");
			this.#streams.set(
				stream,
				Object.freeze({ stream, operationId, created }),
			);
		}
		for (const entry of registration.consumers) {
			const { stream, durable, operationId, startSequence, created } = entry;
			const receipt = this.#streams.get(stream.stream);
			requireMatch(
				receipt !== undefined &&
					receipt.created === stream.created &&
					receipt.operationId === stream.operationId,
				"consumer.stream",
			);
			const key = JSON.stringify([stream.stream, durable]);
			requireMatch(!this.#consumers.has(key), "consumer.duplicate");
			this.#consumers.set(
				key,
				Object.freeze({
					stream: receipt,
					durable,
					operationId,
					startSequence,
					created,
				}),
			);
		}
		Object.freeze(this);
	}

	memberWitnessReceipt(member: ManifestSubscription): NatsStreamReceipt {
		this.#declaration.requireMember(member);
		const name = natsMemberWitnessAddress(this.manifest.generation, member)
			.stream.name;
		const receipt = this.#streams.get(name);
		requireMatch(receipt !== undefined, "witness.registration");
		return receipt;
	}

	streamReceipt(topic: Topic): NatsStreamReceipt {
		const name = addressFor(topic, this.manifest.generation).stream.name;
		const receipt = this.#streams.get(name);
		requireMatch(receipt !== undefined, "stream.registration");
		return receipt;
	}

	async inspectStream(jsm: Inspector, topic: Topic) {
		return this.#declaration.verifyStream(
			jsm,
			topic,
			this.streamReceipt(topic),
		);
	}

	consumerReceipt(member: ManifestSubscription): NatsConsumerReceipt {
		const address = durableAddressFor(
			member,
			this.manifest.generation,
			member.instanceId,
		);
		const receipt = this.#consumers.get(
			JSON.stringify([address.stream.name, address.durable]),
		);
		requireMatch(receipt !== undefined, "consumer.registration");
		return receipt;
	}
	async inspectConsumer(jsm: Inspector, member: ManifestSubscription) {
		const receipt = this.consumerReceipt(member);
		await this.#declaration.verifyStream(jsm, member.topic, receipt.stream);
		const info = await jsm.consumers.info(
			receipt.stream.stream,
			receipt.durable,
		);
		this.verifyConsumer(member, receipt, info);
		return info;
	}

	/** Administrative list and validation of every durable on this one live stream. */
	async inspectPartition(jsm: JetStreamManager, topic: Topic) {
		const partition = this.manifest.partition(topic);
		requireMatch(partition.topic.equals(topic), "partition.live");
		const { state } = await this.inspectStream(jsm, topic);
		const stream = this.streamReceipt(topic);
		const members = partition.subscriptions.map((member) => ({
			member,
			consumer: this.consumerReceipt(member),
		}));
		requireMatch(
			state.consumer_count === members.length,
			"partition.membership",
		);
		const declared = new Map(members.map((row) => [row.consumer.durable, row]));
		const descriptors = new Map<string, ConsumerInfo>();
		for await (const info of jsm.consumers.list(stream.stream)) {
			const row = declared.get(info.name);
			requireMatch(
				row !== undefined && !descriptors.has(info.name),
				"partition.membership",
			);
			this.verifyConsumer(row.member, row.consumer, info);
			descriptors.set(info.name, info);
		}
		return {
			stream,
			state,
			members: members.map(({ consumer }) => {
				const descriptor = descriptors.get(consumer.durable);
				requireMatch(descriptor !== undefined, "partition.membership");
				return { consumer, descriptor };
			}),
		};
	}
	private verifyConsumer(
		member: ManifestSubscription,
		receipt: NatsConsumerReceipt,
		info: ConsumerInfo,
	) {
		requireMatch(
			info.name === receipt.durable &&
				info.stream_name === receipt.stream.stream,
			"consumer.address",
		);
		const expected = this.#declaration.consumerDefinition(member, receipt);
		if (info.created !== receipt.created)
			throw new ConsumerBindingError(
				"missing-topology",
				new Error("registered JetStream durable was replaced"),
			);
		validateDurable(info.config, expected);
	}
}
