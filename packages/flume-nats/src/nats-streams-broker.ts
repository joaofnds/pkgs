import {
	Broker,
	Bytes,
	DeliveredMessage,
	RunningConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import {
	DeliverPolicy,
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/nats-core";
import { connect, RequestError } from "@nats-io/transport-node";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { BrokerProbe } from "./broker-probe";
import { ConnectionLifecycle } from "./connection-lifecycle";
import { consumeOptionsFor } from "./consume-options";
import { ConsumerDrain } from "./consumer-drain";
import { ConsumerHealth } from "./consumer-health";
import { ConsumerRegistry } from "./consumer-registry";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import {
	deliverPolicyFor,
	ensureConsumer,
	ensureStream,
} from "./jetstream-topology";
import { NoopBrokerProbe } from "./noop-broker-probe";
import {
	NatsBrokerOptions,
	ResolvedNatsOptions,
	resolveOptions,
} from "./options";
import { StreamRecovery } from "./stream-recovery";
import { durableFor, STREAM, subjectFor } from "./subject";

interface Connection {
	readonly nc: NatsConnection;
	readonly lifecycle: ConnectionLifecycle;
	readonly js: JetStreamClient;
	readonly jsm: JetStreamManager;
}

// the README's stated bound on each server request, set explicitly so a client
// release that changes its own default cannot move it
const REQUEST_TIMEOUT_MS = 5_000;

export class NatsStreamsBroker implements Broker {
	private connection?: Connection;
	private streamReady = false;
	private readonly running = new ConsumerRegistry();
	private readonly options: ResolvedNatsOptions;
	private readonly probe: BrokerProbe;

	constructor(
		options: NatsBrokerOptions,
		probe: BrokerProbe = new NoopBrokerProbe(),
	) {
		this.options = resolveOptions(options);
		this.probe = new GuardedBrokerProbe(probe);
	}

	async connect(): Promise<void> {
		const nc = await connect(this.options.nats);

		try {
			const jsm = await jetstreamManager(nc, { timeout: REQUEST_TIMEOUT_MS });
			this.connection = {
				nc,
				lifecycle: new ConnectionLifecycle(this.probe),
				js: jetstream(nc, { timeout: REQUEST_TIMEOUT_MS }),
				jsm,
			};
		} catch (error) {
			await nc.close();
			throw error;
		}

		this.probe.connected();
		void this.connection.lifecycle.watch(nc);
	}

	async close(): Promise<void> {
		this.running.stopAll();
		if (this.connection) {
			await this.connection.nc.close();
			this.connection = undefined;
			this.streamReady = false;
		}
	}

	async publish(topic: Topic, body: Bytes): Promise<void> {
		const { js, jsm } = await this.ready();
		const subject = subjectFor(topic.name);

		try {
			await js.publish(subject, body);
		} catch (error) {
			if (!isStreamMissing(error)) throw error;

			await ensureStream(jsm);
			await js.publish(subject, body);
		}
	}

	async consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		const { nc, lifecycle, js, jsm } = await this.ready();
		const durable = durableFor(sub, this.options.instanceId);
		const ensureDurable = (policy: DeliverPolicy): Promise<void> =>
			ensureConsumer(jsm, durable, sub, this.options.ackWait, policy);
		// read before the durable is created, so a stream lost in between fails
		// the durable's creation instead of being recorded as its stream
		const streamCreated = await ensureStream(jsm);
		await ensureDurable(deliverPolicyFor(sub));

		const consumer = await js.consumers.get(STREAM, durable);
		const messages = await consumer.consume(consumeOptionsFor(this.options));
		// registered before any await: notify() only reaches listeners already
		// registered, and the initial pull fires from the constructor
		const status = messages.status();
		const recoveryStatus = messages.status();
		this.running.add(messages);
		void new ConsumerHealth(this.probe, this.options.idleHeartbeat).watch(
			status,
			lifecycle,
			subjectFor(sub.topic.name),
			durable,
			() => this.running.stopRequested(messages) || nc.isClosed(),
		);
		// everything in a recreated stream arrived after the loss, so the
		// durable starts from its first message
		void new StreamRecovery(
			jsm,
			() => ensureDurable(DeliverPolicy.All),
			streamCreated,
		).watch(recoveryStatus);
		void new ConsumerDrain(this.probe, this.options.concurrency, nc, () =>
			this.running.stopRequested(messages),
		).drain(messages, sub.topic, durable, deliver);

		return {
			stop: async () => {
				this.running.stop(messages);
			},
		};
	}

	private connected(): Connection {
		if (!this.connection) throw new BrokerNotConnectedError();
		return this.connection;
	}

	private async ready(): Promise<Connection> {
		const connection = this.connected();
		if (this.streamReady) return connection;

		await ensureStream(connection.jsm);
		this.streamReady = true;

		return connection;
	}
}

// the client reports a subject no stream binds as JetStream being off, with
// the server's no-responders reply as the cause
function isStreamMissing(error: unknown): boolean {
	return (
		error instanceof Error &&
		error.cause instanceof RequestError &&
		error.cause.isNoResponders()
	);
}
