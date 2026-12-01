import { createHash } from "node:crypto";
import {
	ConsumerBindingError,
	DeliveryMode,
	deliveryPolicyRevision,
	InvalidFlumeConfigurationError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	ManifestSubscription,
	Topic,
	TopologyManifest,
	validateAddressPart,
} from "@joaofnds/flume";
import { DiscardPolicy, JetStreamManager } from "@nats-io/jetstream";
import {
	addressFor,
	durableAddressFor,
	natsReplayAddress,
	replayFrameBytes,
	streamFrameBytes,
} from "./nats-address";
import { NatsEnrollmentIntent, NatsStreamReceipt } from "./nats-topology";
import {
	claimBytes,
	durableConfig,
	maxMemberIssuances,
	NatsTopologyOptions,
	NatsTopologyProfile,
	requireMatch,
	streamConfig,
	validateStream,
	witnessBytes,
} from "./nats-topology-profile";
export type Inspector = {
	readonly streams: Pick<JetStreamManager["streams"], "info">;
	readonly consumers: Pick<JetStreamManager["consumers"], "info">;
};

export class NatsDeclaration {
	readonly profile: NatsTopologyProfile;
	private readonly revision: string;
	private readonly capacity = new Map<
		string,
		{ live: number; replay: number; parking: number; control: number }
	>();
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
			const broadcasts = partition.subscriptions.filter(
				(m) => m.delivery === DeliveryMode.Broadcast,
			).length;
			const available =
				this.profile.liveBytes -
				broadcasts * (witnessBytes + maxMemberIssuances * claimBytes);
			const replay = members ? Math.floor(available / (2 * members)) : 0;
			const parkingBudget = members
				? Math.floor(this.profile.parkingBytes / members)
				: 0;
			// Each sink retains one bounded CAS snapshot. Redelivery supplies the original body.
			const pending = Math.max(
				0,
				...partition.subscriptions.map((m) => m.parkingRetry.maxPending),
			);
			const control = Math.min(
				8192 * pending + 2048,
				Math.floor(parkingBudget / 4),
			);
			const parking = parkingBudget - control;
			if (members) {
				requireMatch(
					parking >=
						(this.profile.replicas === 3 ? MAX_PARKING_FRAME_BYTES + 1024 : 1),
					"parking.capacity",
				);
				requireMatch(
					replay >=
						(this.profile.replicas === 3 ? MAX_LIVE_FRAME_BYTES + 1024 : 1),
					"replay.capacity",
				);
			}
			this.capacity.set(partition.topic.key(), {
				live: available - replay * members,
				replay,
				parking,
				control,
			});
			for (const member of partition.subscriptions) {
				requireMatch(
					member.execution.source.leaseMs !== "override" ||
						member.execution.leaseMs === this.profile.ackWaitMs,
					"subscription.execution.leaseMs",
				);
				this.requireRetentionAbove(member);
				addressFor(member.parking, manifest.generation);
				addressFor(member.parking, manifest.generation, "control");
				natsReplayAddress(member, manifest.generation);
				durableAddressFor(member, manifest.generation, member.instanceId);
			}
		}
	}

	streamDefinition(
		topic: Topic,
		operationId: string,
		replay?: "replay" | "control",
	) {
		validateAddressPart(operationId, "nats.topology.operationId");
		const partition = this.manifest.partition(topic);
		const budget = this.capacity.get(partition.topic.key());
		requireMatch(budget !== undefined, "stream.capacity");
		const address = addressFor(topic, this.manifest.generation, replay);
		if (replay === "control") {
			const capacity = budget.control;
			requireMatch(capacity > 0, "parking.control.capacity");
			return {
				...streamConfig(
					address,
					capacity,
					Math.max(1, capacity - 512),
					this.profile.replicas,
					this.metadata(operationId),
				),
				max_msgs: 1,
				discard: DiscardPolicy.Old,
				deny_purge: true,
			};
		}
		const capacity = replay
			? budget.replay
			: topic.parking
				? budget.parking
				: budget.live;
		const config = streamConfig(
			address,
			capacity,
			replay
				? replayFrameBytes(address.stream)
				: streamFrameBytes(topic, address.stream),
			this.profile.replicas,
			this.metadata(operationId),
		);
		if (replay) return { ...config, max_consumers: 1 };
		const retention = this.profile.parkingRetentionMs;
		if (topic.parking && retention !== undefined)
			return { ...config, max_age: retention * 1_000_000 };
		return config;
	}

	private requireRetentionAbove(member: ManifestSubscription) {
		const retention = this.profile.parkingRetentionMs;
		const floor = member.parkingRetry.episodeTimeoutMs + this.profile.ackWaitMs;
		if (retention !== undefined && retention <= floor)
			throw new InvalidFlumeConfigurationError(
				"nats.topology.parkingRetentionMs",
				`above ${floor} ms, the parking episode plus the lease`,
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
		const address = this.memberRoute(member, intent.stream.stream).address;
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
	memberRoute(member: ManifestSubscription, stream: string) {
		const live = durableAddressFor(
			member,
			this.manifest.generation,
			member.instanceId,
		);
		if (stream === live.stream.name)
			return { address: live, topic: member.topic, replay: undefined };
		const address = natsReplayAddress(member, this.manifest.generation);
		requireMatch(stream === address.stream.name, "enrollment.address");
		return { address, topic: member.parking, replay: "replay" as const };
	}
	private metadata(operationId: string) {
		return { "flume.manifest": this.revision, "flume.operation": operationId };
	}

	async verifyStream(
		jsm: Inspector,
		topic: Topic,
		receipt: NatsStreamReceipt,
		replay?: "replay" | "control",
	) {
		const expected = this.streamDefinition(topic, receipt.operationId, replay);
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
