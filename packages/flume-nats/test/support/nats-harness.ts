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
import {
	BrokerProbe,
	NatsBrokerOptions,
	NatsStreamsBroker,
} from "../../src/index";
import { streamFor } from "../../src/nats-address";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";

export const NATS_URL = "nats://localhost:4223";
export const RECOVERY_IDLE_HEARTBEAT_MS = 500;

export class NatsHarness implements AsyncDisposable {
	private readonly brokers: NatsStreamsBroker[] = [];
	private readonly proxies: FaultProxy[] = [];
	readonly probe = new RecordingBrokerProbe();
	readonly js;

	private constructor(
		private readonly connection: NatsConnection,
		readonly jsm: JetStreamManager,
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
	): Promise<NatsHarness> {
		const nats = { servers: NATS_URL, user: account, pass: "test" };
		const connection = await connect(nats);

		try {
			return new NatsHarness(
				connection,
				await jetstreamManager(connection),
				nats,
				brokerOptions,
			);
		} catch (error) {
			await connection.close();
			throw error;
		}
	}

	async startBroker(
		nats: NodeConnectionOptions = {},
		probe: BrokerProbe = this.probe,
		options: Pick<
			NatsBrokerOptions,
			"ackWait" | "generation" | "instanceId"
		> = {},
	): Promise<NatsStreamsBroker> {
		const broker = new NatsStreamsBroker(
			{
				ackWait: 2000,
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

	async proxy(): Promise<FaultProxy> {
		const proxy = await FaultProxy.start(NATS_URL);
		this.proxies.push(proxy);
		return proxy;
	}

	async observePull(
		durable: string,
		generation = this.brokerOptions.generation,
	): Promise<NatsSubscription> {
		const stream = streamFor(generation);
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
