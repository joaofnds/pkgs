import { DEFAULT_TOPOLOGY_GENERATION } from "@joaofnds/flume";
import { FaultProxy } from "@joaofnds/flume-test-support";
import {
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import {
	NatsConnection,
	Subscription as NatsSubscription,
} from "@nats-io/nats-core";
import { connect, NodeConnectionOptions } from "@nats-io/transport-node";
import { NatsBroadcastGrant, NatsTopology } from "../../src";
import {
	BrokerProbe,
	NatsBrokerOptions,
	NatsStreamsBroker,
} from "../../src/index";
import { ConsumerAddress } from "../../src/nats-address";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { NATS_URL } from "./endpoint";
import { FixtureRegistration, RegisteredFixture } from "./registered-topology";

export { NATS_URL };
export const RECOVERY_IDLE_HEARTBEAT_MS = 500;

export class NatsHarness implements AsyncDisposable {
	private registered?: NatsTopology;
	grants: readonly NatsBroadcastGrant[] = [];
	private readonly brokers: NatsStreamsBroker[] = [];
	private readonly proxies: FaultProxy[] = [];
	readonly probe = new RecordingBrokerProbe();
	readonly js;

	private constructor(
		private readonly connection: NatsConnection,
		readonly jsm: JetStreamManager,
		private readonly serverUrl: string,
		private readonly nats: NodeConnectionOptions,
		private readonly brokerOptions: Pick<
			NatsBrokerOptions,
			"generation" | "idleHeartbeat"
		>,
	) {
		this.js = jetstream(connection);
	}

	static async start(
		account = "shared",
		brokerOptions: Pick<NatsBrokerOptions, "generation" | "idleHeartbeat"> = {},
		serverUrl = NATS_URL,
	): Promise<NatsHarness> {
		const nats = { servers: serverUrl, user: account, pass: "test" };
		const connection = await connect(nats);

		try {
			return new NatsHarness(
				connection,
				await jetstreamManager(connection),
				serverUrl,
				nats,
				brokerOptions,
			);
		} catch (error) {
			await connection.close();
			throw error;
		}
	}

	get generation(): string {
		return this.brokerOptions.generation ?? DEFAULT_TOPOLOGY_GENERATION;
	}

	async provision(spec: FixtureRegistration): Promise<NatsTopology> {
		const fixture = await RegisteredFixture.setup(
			this.jsm,
			{
				generation: this.generation,
				...spec,
			},
			this.nats.user,
		);
		this.registered = fixture.topology();
		this.grants = fixture.grants;
		return this.registered;
	}

	async startBroker(
		nats: NodeConnectionOptions = {},
		probe: BrokerProbe = this.probe,
		options: Pick<
			NatsBrokerOptions,
			| "topology"
			| "broadcastGrants"
			| "ackWait"
			| "generation"
			| "instanceId"
			| "concurrency"
			| "admission"
			| "transport"
			| "managedReplacement"
		> = {},
	): Promise<NatsStreamsBroker> {
		const broker = new NatsStreamsBroker(
			{
				topology: this.registered,
				broadcastGrants: this.grants,
				ackWait: this.registered?.profile.ackWaitMs ?? 30000,
				...this.brokerOptions,
				...options,
				nats: { ...this.nats, ...nats },
			},
			probe,
		);
		this.brokers.push(broker);

		await broker.connect();
		return broker;
	}

	async proxy(onDial?: () => void): Promise<FaultProxy> {
		const proxy = await FaultProxy.start(this.serverUrl, onDial);
		this.proxies.push(proxy);
		return proxy;
	}

	async observeInbox(subject: string) {
		const messages = this.connection.subscribe(subject);
		await this.connection.flush();
		return messages;
	}

	async observeAcks({ stream, durable }: ConsumerAddress) {
		const replies = this.connection.subscribe(
			`$JS.ACK.${stream.name}.${durable}.>`,
		);
		await this.connection.flush();
		return replies;
	}

	async observePull({
		stream,
		durable,
	}: ConsumerAddress): Promise<NatsSubscription> {
		const requests = this.connection.subscribe(
			`$JS.API.CONSUMER.MSG.NEXT.${stream.name}.${durable}`,
			{ max: 1 },
		);
		await this.connection.flush();

		return requests;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		try {
			await Promise.all(this.brokers.map((broker) => broker.close()));
		} finally {
			try {
				await this.connection.close();
			} finally {
				for (const proxy of this.proxies) proxy.close();
			}
		}
	}
}
