import {
	activateConsumer,
	Broker,
	Bytes,
	ConsumerBindingError,
	ConsumerLifetime,
	ConsumerObservation,
	DeliveredMessage,
	PreparedConsumer,
	RunningConsumer,
	Subscription,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import {
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import {
	ConnectionError,
	NatsConnection,
	TimeoutError,
} from "@nats-io/nats-core";
import { connect, RequestError } from "@nats-io/transport-node";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { BrokerProbe } from "./broker-probe";
import { ConnectionLifecycle } from "./connection-lifecycle";
import { consumeOptionsFor } from "./consume-options";
import { ConsumerEndedError } from "./consumer-ended-error";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import {
	deliverPolicyFor,
	ensureConsumer,
	ensureStream,
} from "./jetstream-topology";
import { addressFor, consumerAddressFor, StreamAddress } from "./nats-address";
import { NatsConsumer } from "./nats-consumer";
import { natsFailureReason } from "./nats-failure-reason";
import { NoopBrokerProbe } from "./noop-broker-probe";
import {
	NatsBrokerOptions,
	ResolvedNatsOptions,
	resolveOptions,
} from "./options";
import { PullReplyInbox } from "./pull-reply-inbox";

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
	private readonly readyStreams = new Set<string>();
	private readonly running = new Set<NatsConsumer>();
	private readonly preparing = new Set<Promise<PreparedConsumer>>();
	private owner = new ConsumerLifetime("starting");
	private opening?: Promise<void>;
	private closing?: Promise<void>;
	private closed = false;
	private readonly options: ResolvedNatsOptions;
	private readonly probe: GuardedBrokerProbe;

	constructor(
		options: NatsBrokerOptions,
		probe: BrokerProbe = new NoopBrokerProbe(),
	) {
		this.options = resolveOptions(options);
		this.probe = new GuardedBrokerProbe(probe);
	}

	get lifetime(): ConsumerObservation {
		return this.owner.observation;
	}

	connect(): Promise<void> {
		if (this.closed) {
			this.owner = new ConsumerLifetime("starting");
			this.closed = false;
			this.closing = undefined;
		}
		if (this.closing || this.owner.state.status === "terminal")
			return Promise.reject(new BrokerNotConnectedError());

		this.opening ??= this.open();
		return this.opening;
	}

	private async open(): Promise<void> {
		let nc: NatsConnection | undefined;
		try {
			nc = await connect(this.options.nats);
			if (this.closing) throw new BrokerNotConnectedError();

			const jsm = await jetstreamManager(nc, { timeout: REQUEST_TIMEOUT_MS });
			if (this.closing) throw new BrokerNotConnectedError();

			const lifecycle = new ConnectionLifecycle(this.probe);
			this.connection = {
				nc,
				lifecycle,
				js: jetstream(nc, { timeout: REQUEST_TIMEOUT_MS }),
				jsm,
			};
			const owner = this.owner;
			lifecycle.subscribe({
				disconnected: () => owner.stall(),
				reconnected: () => owner.resume(),
			});
			void lifecycle.watch(nc);
			void nc.closed().then((cause) => this.connectionEnded(owner, cause));
			owner.resume();
			this.probe.connected();
		} catch (cause) {
			await nc?.close();
			if (!this.closing) {
				this.owner.fail(
					natsFailureReason(cause, "failed"),
					cause,
					"connection",
				);
				this.opening = undefined;
				this.closed = true;
			}
			throw cause;
		}
	}

	private connectionEnded(owner: ConsumerLifetime, cause: unknown): void {
		if (owner !== this.owner || this.closing) return;

		const error = cause ?? new ConsumerEndedError();
		const exhausted =
			cause === undefined ||
			cause instanceof ConnectionError ||
			cause instanceof TimeoutError;
		const reason = natsFailureReason(error, exhausted ? "exhausted" : "failed");
		NatsConsumer.connectionLost(this.running, owner, reason, error);
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;

		this.closed = false;
		this.owner.drain();
		this.closing = this.shutdown();
		return this.closing;
	}

	private async shutdown(): Promise<void> {
		const connection = this.connection;
		this.connection = undefined;
		const stops = [...this.running].map(async (consumer) => consumer.stop());
		try {
			const results = await Promise.allSettled([
				...stops,
				connection?.nc.close(),
				this.opening?.catch(() => {}),
				Promise.allSettled(this.preparing),
			]);
			const errors = results.flatMap((r) =>
				r.status === "rejected" ? [r.reason] : [],
			);
			if (errors.length)
				throw new AggregateError(errors, "NATS broker shutdown failed");
		} finally {
			this.opening = undefined;
			this.readyStreams.clear();
			this.owner.stop();
			this.closed = true;
		}
	}

	async publish(topic: Topic, body: Bytes): Promise<void> {
		const { stream, subject } = addressFor(topic, this.options.generation);
		validateTopicFrame(topic, body);
		const bytes = Uint8Array.from(body);
		const { js, jsm } = await this.ready(stream);
		const options = { expect: { streamName: stream.name } };

		try {
			await js.publish(subject, bytes, options);
		} catch (error) {
			if (!isStreamMissing(error)) throw error;

			await ensureStream(jsm, stream);
			await js.publish(subject, bytes, options);
		}
	}

	async consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return activateConsumer(await this.prepare(sub, deliver));
	}

	prepare(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const operation = this.bind(sub, deliver, signal).catch(
			(cause: unknown) => {
				const reason = natsFailureReason(cause, "failed");
				if (reason === "failed") throw cause;

				throw new ConsumerBindingError(reason, cause);
			},
		);
		this.preparing.add(operation);
		const remove = () => this.preparing.delete(operation);
		void operation.then(remove, remove);
		return operation;
	}

	private async bind(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		signal?.throwIfAborted();
		const address = consumerAddressFor(
			sub,
			this.options.generation,
			this.options.instanceId,
		);
		const connection = await this.ready(address.stream);
		await ensureConsumer(connection.jsm, address, {
			ackWaitMs: this.options.ackWait,
			maxAttempts: sub.retry.maxAttempts,
			startPolicy: deliverPolicyFor(sub),
		});
		const inbox = new PullReplyInbox(connection.nc);
		const pulls = jetstream(inbox.connection, { timeout: REQUEST_TIMEOUT_MS });
		const durable = await pulls.consumers.get(
			address.stream.name,
			address.durable,
		);
		signal?.throwIfAborted();
		if (this.connection !== connection || connection.nc.isClosed())
			throw new BrokerNotConnectedError();

		const handle = new NatsConsumer(
			{
				address,
				open: () => durable.consume(consumeOptionsFor(this.options)),
				deliver,
				connection: connection.lifecycle,
				revoked: inbox.revoked,
				connectionClosed: () => connection.nc.isClosed(),
				release: () => this.running.delete(handle),
			},
			this.probe,
			this.options,
		);
		this.running.add(handle);
		return handle;
	}

	private connected(): Connection {
		if (!this.connection) throw new BrokerNotConnectedError();
		return this.connection;
	}

	private async ready(stream: StreamAddress): Promise<Connection> {
		const connection = this.connected();
		if (this.readyStreams.has(stream.name)) return connection;

		await ensureStream(connection.jsm, stream);
		if (this.connection !== connection) throw new BrokerNotConnectedError();

		this.readyStreams.add(stream.name);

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
