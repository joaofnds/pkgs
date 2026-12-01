import {
	DEFAULT_TOPOLOGY_GENERATION,
	DeliveryMode,
	ManifestSubscription,
	ManifestSubscriptionInput,
	Subscription,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { JetStreamManager } from "@nats-io/jetstream";
import {
	NatsConsumerReceipt,
	NatsStreamReceipt,
	NatsTopology,
	NatsTopologyAdmin,
	NatsTopologyOptions,
} from "../../src";
import {
	NatsBroadcastGrant,
	provisionNatsClaim,
} from "../../src/nats-broadcast-grant";
import { createMemberWitness } from "../../src/nats-member-witness";

export interface FixtureRegistration {
	readonly generation?: string;
	readonly ackWaitMs?: number;
	readonly liveBytes?: number;
	readonly parkingBytes?: number;
	readonly parkingRetentionMs?: number;
	readonly topics?: readonly Topic[];
	readonly subscriptions?: readonly (
		Subscription | { sub: Subscription; instanceId: string }
	)[];
}

export function fixtureManifest(spec: FixtureRegistration) {
	const groups = new Map<string, ManifestSubscriptionInput[]>();
	for (const topic of spec.topics ?? []) groups.set(topic.name, []);
	for (const input of spec.subscriptions ?? []) {
		const sub = input instanceof Subscription ? input : input.sub;
		const instanceId =
			input instanceof Subscription ? sub.instanceId : input.instanceId;
		const rows = groups.get(sub.topic.name) ?? [];
		rows.push({
			name: sub.name,
			namespace: sub.namespace,
			delivery: sub.delivery,
			startFrom: sub.startFrom,
			maxAttempts: sub.retry.maxAttempts,
			hookRevision: sub.hookRevision,
			execution: sub.execution,
			retryDelay: sub.retryDelay,
			parkingRetry: sub.parkingRetry,
			instanceId:
				sub.delivery === DeliveryMode.Broadcast ? instanceId : undefined,
		});
		groups.set(sub.topic.name, rows);
	}
	return new TopologyManifest({
		generation: spec.generation ?? DEFAULT_TOPOLOGY_GENERATION,
		topics: [...groups].map(([name, subscriptions]) => ({
			name,
			subscriptions,
		})),
	});
}

/** Single-node test storage. The production default uses R3 file streams. */
export class RegisteredFixture {
	private readonly admin: NatsTopologyAdmin;
	readonly grants: NatsBroadcastGrant[] = [];
	readonly streams: NatsStreamReceipt[] = [];
	readonly consumers: NatsConsumerReceipt[] = [];
	readonly options: NatsTopologyOptions;
	constructor(
		readonly jsm: JetStreamManager,
		readonly manifest: TopologyManifest,
		options: NatsTopologyOptions = {},
		readonly authority: string = crypto.randomUUID(),
	) {
		this.options = {
			profile: "single-node-test",
			liveBytes: 1024 ** 2,
			parkingBytes: 1024 ** 2,
			ackWaitMs: 30000,
			...options,
		};
		this.admin = new NatsTopologyAdmin(jsm, manifest, this.options);
	}
	async routes() {
		for (const row of this.manifest.topics)
			for (const topic of [
				row.topic,
				...row.subscriptions.map((s) => s.parking),
			])
				this.streams.push(
					await this.admin.createStream(topic, crypto.randomUUID()),
				);
	}
	async enroll(member: ManifestSubscription, principal?: string) {
		const stream = await this.topology().inspectStream(this.jsm, member.topic);
		const receipt = this.streams.find((s) => s.stream === stream.config.name);
		if (!receipt) throw new Error("stream was not provisioned");
		const intent = await this.admin.enrollmentIntent(
			member,
			receipt,
			crypto.randomUUID(),
		);
		this.consumers.push(await this.admin.createConsumer(member, intent));
		this.streams.push(
			await this.admin.createStream(
				member.parking,
				crypto.randomUUID(),
				"control",
			),
		);
		const replay = await this.admin.createStream(
			member.parking,
			crypto.randomUUID(),
			"replay",
		);
		this.streams.push(replay);
		const replayIntent = await this.admin.enrollmentIntent(
			member,
			replay,
			crypto.randomUUID(),
		);
		this.consumers.push(await this.admin.createConsumer(member, replayIntent));
		if (member.delivery === DeliveryMode.Broadcast)
			this.streams.push(
				await createMemberWitness(
					this.jsm,
					this.topology(),
					member,
					crypto.randomUUID(),
				),
			);
		if (member.delivery === DeliveryMode.Broadcast && principal !== undefined) {
			this.grants.push(
				await provisionNatsClaim(this.jsm, this.topology(), member, {
					authority: this.authority,
					generation: this.manifest.generation,
					member: member.parking.key(),
					issuanceId: crypto.randomUUID(),
					principal,
				}),
			);
		}
	}
	topology() {
		return new NatsTopology(this.manifest, this, this.options);
	}
	static async provision(jsm: JetStreamManager, spec: FixtureRegistration) {
		return (await RegisteredFixture.setup(jsm, spec)).topology();
	}
	static async setup(
		jsm: JetStreamManager,
		spec: FixtureRegistration,
		principal?: string,
	) {
		const fixture = new RegisteredFixture(jsm, fixtureManifest(spec), {
			ackWaitMs: spec.ackWaitMs ?? 30000,
			liveBytes: spec.liveBytes ?? 1024 ** 2,
			parkingBytes: spec.parkingBytes ?? 1024 ** 2,
			parkingRetentionMs: spec.parkingRetentionMs,
		});
		await fixture.routes();
		for (const row of fixture.manifest.topics)
			for (const member of row.subscriptions)
				await fixture.enroll(member, principal);
		return fixture;
	}
}
