import {
	DeliveryMode,
	ManifestSubscription,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { JetStreamManager } from "@nats-io/jetstream";
import { addressFor, durableAddressFor } from "./nats-address";
import {
	createMemberWitness,
	inspectMemberWitness,
	natsMemberWitnessAddress,
} from "./nats-member-witness";
import {
	NatsConsumerReceipt,
	NatsEnrollmentIntent,
	NatsRegistration,
	NatsStreamReceipt,
	NatsTopology,
} from "./nats-topology";
import { NatsTopologyAdmin } from "./nats-topology-admin";
import {
	NatsTopologyOptions,
	NatsTopologyProfile,
} from "./nats-topology-profile";

export class NatsTopologyOperator {
	private readonly admin: NatsTopologyAdmin;
	private readonly contract: string;
	private readonly options: NatsTopologyOptions;

	constructor(
		private readonly journal: DeploymentJournal,
		private readonly jsm: JetStreamManager,
		private readonly manifest: TopologyManifest,
		options: NatsTopologyOptions = {},
	) {
		const profile = new NatsTopologyProfile(options);
		this.options = Object.freeze({
			profile: profile.replicas === 3 ? "replicated" : "single-node-test",
			liveBytes: profile.liveBytes,
			parkingBytes: profile.parkingBytes,
			ackWaitMs: profile.ackWaitMs,
			parkingRetentionMs: profile.parkingRetentionMs,
		});
		this.admin = new NatsTopologyAdmin(jsm, manifest, this.options);
		this.contract = JSON.stringify([
			manifest.revision,
			profile.replicas,
			profile.liveBytes,
			profile.parkingBytes,
			profile.ackWaitMs,
			// Appending an unset retention would change the contract of every topology
			// registered before parkingRetentionMs existed, and register() would refuse it.
			...(profile.parkingRetentionMs === undefined
				? []
				: [profile.parkingRetentionMs]),
		]);
	}

	async registerStream(
		topic: Topic,
		replay?: "replay" | "control",
	): Promise<NatsStreamReceipt> {
		this.manifest.partition(topic);
		const target = addressFor(topic, this.manifest.generation, replay).stream
			.name;
		const submit = async (_intent: string, id: string) =>
			JSON.stringify(await this.admin.createStream(topic, id, replay));
		const receipt = await this.journal.register(
			{ kind: "nats.stream", target, contract: this.contract },
			{
				capture: async () => target,
				apply: submit,
				reconcile: submit,
				verify: async (saved) => {
					const registered = new NatsTopology(
						this.manifest,
						{ streams: [JSON.parse(saved)], consumers: [] },
						this.options,
					);
					await registered.inspectStream(this.jsm, topic, replay);
				},
			},
		);
		return JSON.parse(receipt);
	}

	async enroll(
		member: ManifestSubscription,
		replay?: "replay",
	): Promise<NatsConsumerReceipt> {
		this.admin.requireMember(member);
		const stream = await this.registerStream(
			replay ? member.parking : member.topic,
			replay,
		);
		const { durable } = durableAddressFor(
			member,
			this.manifest.generation,
			member.instanceId,
		);
		const target = JSON.stringify([stream.stream, durable]);
		const submit = async (saved: string, operationId: string) => {
			const intent: NatsEnrollmentIntent = JSON.parse(saved);
			if (
				intent.operationId !== operationId ||
				intent.durable !== durable ||
				intent.stream.created !== stream.created
			)
				throw new Error("incompatible persisted JetStream enrollment");
			return JSON.stringify(await this.admin.createConsumer(member, intent));
		};
		const receipt = await this.journal.register(
			{ kind: "nats.consumer", target, contract: this.contract },
			{
				capture: async (id) =>
					JSON.stringify(await this.admin.enrollmentIntent(member, stream, id)),
				apply: submit,
				reconcile: submit,
				verify: async (saved) => {
					const registered = new NatsTopology(
						this.manifest,
						{ streams: [stream], consumers: [JSON.parse(saved)] },
						this.options,
					);
					await registered.inspectConsumer(this.jsm, member, replay);
				},
			},
		);
		return JSON.parse(receipt);
	}

	private async registerWitness(
		member: ManifestSubscription,
		streams: NatsStreamReceipt[],
		consumers: NatsConsumerReceipt[],
	) {
		const authority = this.journal.status().authority;
		const registeredTopology = (physical: NatsStreamReceipt[]) =>
			new NatsTopology(
				this.manifest,
				{ authority, streams: physical, consumers },
				this.options,
			);
		const target = natsMemberWitnessAddress(this.manifest.generation, member)
			.stream.name;
		const submit = async (_saved: string, id: string) =>
			JSON.stringify(
				await createMemberWitness(
					this.jsm,
					registeredTopology(streams),
					member,
					id,
				),
			);
		const saved = await this.journal.register(
			{ kind: "nats.member", target, contract: this.contract },
			{
				capture: async () => target,
				apply: submit,
				reconcile: submit,
				verify: async (receipt) => {
					await inspectMemberWitness(
						this.jsm,
						registeredTopology([...streams, JSON.parse(receipt)]),
						member,
					);
				},
			},
		);
		return JSON.parse(saved) as NatsStreamReceipt;
	}

	async provision(): Promise<NatsRegistration> {
		const streams: NatsStreamReceipt[] = [];
		const consumers: NatsConsumerReceipt[] = [];
		for (const { topic, subscriptions } of this.manifest.topics) {
			streams.push(await this.registerStream(topic));
			for (const member of subscriptions) {
				streams.push(
					await this.registerStream(member.parking),
					await this.registerStream(member.parking, "control"),
				);
				consumers.push(await this.enroll(member));
				streams.push(await this.registerStream(member.parking, "replay"));
				consumers.push(await this.enroll(member, "replay"));
				if (member.delivery === DeliveryMode.Broadcast)
					streams.push(await this.registerWitness(member, streams, consumers));
			}
		}
		await this.journal.assertIdle();
		return { authority: this.journal.status().authority, streams, consumers };
	}
}
