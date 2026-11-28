import { createHash } from "node:crypto";
import {
	ConsumerBindingError,
	deliveryPolicyRevision,
	MAX_PARKING_FRAME_BYTES,
	ManifestSubscription,
	Topic,
	TopologyManifest,
	validateAddressPart,
} from "@joaofnds/flume";
import { JetStreamManager } from "@nats-io/jetstream";
import {
	addressFor,
	durableAddressFor,
	streamFrameBytes,
} from "./nats-address";
import { NatsEnrollmentIntent, NatsStreamReceipt } from "./nats-topology";
import {
	durableConfig,
	NatsTopologyOptions,
	NatsTopologyProfile,
	requireMatch,
	streamConfig,
	validateStream,
} from "./nats-topology-profile";
export type Inspector = {
	readonly streams: Pick<JetStreamManager["streams"], "info">;
	readonly consumers: Pick<JetStreamManager["consumers"], "info">;
};

export class NatsDeclaration {
	readonly profile: NatsTopologyProfile;
	private readonly revision: string;
	constructor(
		readonly manifest: TopologyManifest,
		options: NatsTopologyOptions,
	) {
		this.profile = new NatsTopologyProfile(options);
		this.revision = createHash("sha256")
			.update(manifest.revision)
			.digest("hex");
		// Validate every derived name before granting the first administrative write.
		for (const partition of manifest.topics) {
			addressFor(partition.topic, manifest.generation);
			const members = partition.subscriptions.length;
			if (members)
				requireMatch(
					Math.floor(this.profile.parkingBytes / members) >=
						(this.profile.replicas === 3 ? MAX_PARKING_FRAME_BYTES + 1024 : 1),
					"parking.capacity",
				);
			for (const member of partition.subscriptions) {
				requireMatch(
					member.execution.source.leaseMs !== "override" ||
						member.execution.leaseMs === this.profile.ackWaitMs,
					"subscription.execution.leaseMs",
				);
				addressFor(member.parking, manifest.generation);
				durableAddressFor(member, manifest.generation, member.instanceId);
			}
		}
	}

	streamDefinition(topic: Topic, operationId: string) {
		validateAddressPart(operationId, "nats.topology.operationId");
		const partition = this.manifest.partition(topic);
		const capacity =
			topic.parking === undefined
				? this.profile.liveBytes
				: Math.floor(
						this.profile.parkingBytes / partition.subscriptions.length,
					);
		requireMatch(
			Number.isSafeInteger(capacity) && capacity > 0,
			"parking.capacity",
		);
		const address = addressFor(topic, this.manifest.generation);
		return streamConfig(
			address,
			capacity,
			streamFrameBytes(topic, address.stream),
			this.profile.replicas,
			this.metadata(operationId),
		);
	}

	requireMember(member: ManifestSubscription): void {
		requireMatch(
			member.manifestRevision === this.manifest.revision,
			"membership.revision",
		);
		const declared = this.manifest
			.partition(member.topic)
			.subscriptions.find((entry) => entry.parking.equals(member.parking));
		requireMatch(
			declared !== undefined &&
				member.topic.equals(declared.topic) &&
				member.name === declared.name &&
				member.namespace === declared.namespace &&
				member.delivery === declared.delivery &&
				member.instanceId === declared.instanceId &&
				member.maxAttempts === declared.maxAttempts &&
				member.startFrom === declared.startFrom &&
				member.hookRevision === declared.hookRevision &&
				deliveryPolicyRevision(member.execution, member.retryDelay) ===
					deliveryPolicyRevision(declared.execution, declared.retryDelay),
			"membership",
		);
	}

	consumerDefinition(
		member: ManifestSubscription,
		intent: NatsEnrollmentIntent,
	) {
		this.requireMember(member);
		const address = durableAddressFor(
			member,
			this.manifest.generation,
			member.instanceId,
		);
		requireMatch(
			intent.durable === address.durable &&
				intent.stream.stream === address.stream.name,
			"enrollment.address",
		);
		requireMatch(
			Number.isSafeInteger(intent.startSequence) && intent.startSequence >= 1,
			"enrollment.startSequence",
		);
		validateAddressPart(intent.operationId, "nats.topology.operationId");
		return durableConfig(address, intent.startSequence, this.profile, {
			...this.metadata(intent.operationId),
			"flume.streamCreated": intent.stream.created,
		});
	}
	private metadata(operationId: string) {
		return { "flume.manifest": this.revision, "flume.operation": operationId };
	}

	async verifyStream(jsm: Inspector, topic: Topic, receipt: NatsStreamReceipt) {
		const expected = this.streamDefinition(topic, receipt.operationId);
		requireMatch(receipt.stream === expected.name, "stream.name");
		const info = await jsm.streams.info(expected.name);
		if (info.created !== receipt.created)
			throw new ConsumerBindingError(
				"missing-topology",
				new Error("registered JetStream stream was replaced"),
			);
		validateStream(info.config, expected);
		return info;
	}
}
