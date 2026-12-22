import {
	activateConsumer,
	Broker,
	BrokerClosedError,
	BrokerFactory,
	Bytes,
	CloseIncompleteError,
	ConsumerTerms,
	DeliveredMessage,
	DeliveryMode,
	EventId,
	FlumeInstance,
	MAX_PUBLISH_DEADLINE_MS,
	ParkingStore,
	PreparedConsumer,
	PublishRefusedError,
	PublishRejectedError,
	RetentionSweep,
	RunningConsumer,
	reconnectDelayMs,
	Subscription,
	Topic,
	untilAborted,
} from "@joaofnds/flume";
import {
	Consumer,
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { elapsed } from "./elapsed";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { untilAnswered } from "./jetstream-answers";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { NatsBrokerAlreadyConnectedError } from "./nats-broker-already-connected-error";
import { NatsBrokerNotConnectedError } from "./nats-broker-not-connected-error";
import {
	NatsBrokerOptions,
	validateNatsBrokerOptions,
} from "./nats-broker-options";
import {
	ConnectionSettings,
	connectionOptions,
	isPermanentDialError,
} from "./nats-connection";
import { NatsConnectionState } from "./nats-connection-state";
import { NatsConsumer, Routes } from "./nats-consumer";
import {
	consumerName,
	positionName,
	pullSubject,
	redriveStreamName,
	StreamOrigin,
	topicStreamName,
	topicSubject,
} from "./nats-names";
import { NatsParkingPublisher } from "./nats-parking-publisher";
import { NatsParkingStore } from "./nats-parking-store";
import { NatsRetentionSweep } from "./nats-retention-sweep";
import { NatsTopologyStore } from "./nats-topology-store";
import { NoWaitPullSource } from "./no-wait-pull-source";
import {
	deniedPermission,
	duplicateInProcess,
	foundNoStream,
	reachedStreamLimit,
	streamIsMissing,
} from "./publish-failure";

/** How long a publish and its repeats may take in all. No shorter than the longest publish deadline, so the dispatcher's deadline, not the client's, decides when an emit is unknown. */
export const PUBLISH_REQUEST_TIMEOUT_MS = MAX_PUBLISH_DEADLINE_MS;

/** How long a deduplicated publish waits before it repeats a publish the server answered as a duplicate still in process. */
export const IN_PROCESS_RETRY_DELAY_MS = 100;

export function natsBroker(options: NatsBrokerOptions): BrokerFactory {
	return (instance) => new NatsBroker(instance, options);
}

interface Connecting {
	readonly controller: AbortController;
	readonly attempt: Promise<void>;
}

interface Session {
	readonly connection: NatsConnection;
	readonly state: NatsConnectionState;
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
}

export class NatsBroker implements Broker {
	private session?: Session;
	readonly topology: NatsTopologyStore;
	readonly parking: ParkingStore;
	readonly retention: RetentionSweep;
	private connecting?: Connecting;
	private readonly lateDials = new Set<Promise<void>>();
	private readonly probe: GuardedBrokerProbe;
	private readonly settings: ConnectionSettings;
	private readonly deduplication: boolean;

	constructor(
		readonly instance: FlumeInstance,
		options: NatsBrokerOptions,
		private readonly dialServer: typeof connect = connect,
	) {
		validateNatsBrokerOptions(options);
		this.settings = {
			servers: [...options.servers],
			authenticator: options.authenticator,
		};
		this.deduplication = options.deduplication === true;

		this.topology = new NatsTopologyStore({
			session: () => this.open(),
			replicas: options.replicas,
			instance,
		});
		this.parking = new NatsParkingStore(() => this.open(), instance.clock);
		this.retention = new NatsRetentionSweep(() => this.open());
		this.probe = new GuardedBrokerProbe(
			options.probe ?? new LoggingBrokerProbe(),
		);
	}

	get connected(): boolean {
		return this.session?.state.connected ?? false;
	}

	async connect(signal: AbortSignal): Promise<void> {
		if (this.connecting || this.session)
			throw new NatsBrokerAlreadyConnectedError();

		const controller = new AbortController();
		const attempt = this.dialUntilConnected(
			AbortSignal.any([signal, controller.signal]),
		);
		this.connecting = { controller, attempt: attempt.catch(() => {}) };
		try {
			await attempt;
		} finally {
			this.connecting = undefined;
		}
	}

	// The driver's close skips the outbound flush and destroys the socket at
	// once, so the signal bounds only the wait on a dial still in flight, which
	// the driver gives no way to end and which closes on arrival.
	async close(signal: AbortSignal): Promise<void> {
		const connecting = this.connecting;
		connecting?.controller.abort(new BrokerClosedError());
		await connecting?.attempt;
		await this.session?.connection.close();
		this.session = undefined;
		if (this.lateDials.size === 0) return;

		try {
			await untilAborted(Promise.all(this.lateDials), signal);
		} catch (cause) {
			throw new CloseIncompleteError({
				outstanding: this.settings.servers,
				cause,
			});
		}
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		const session = this.session;
		if (!session?.state.connected)
			throw new PublishRefusedError("disconnected", eventId);

		const stream = topicStreamName(topic);
		const deduplicated = this.deduplication
			? { msgID: `${eventId.producer}:${eventId.value}` }
			: {};
		const startedAt = this.instance.clock.monotonicNow();
		let timeoutMs = PUBLISH_REQUEST_TIMEOUT_MS;
		for (;;) {
			try {
				await session.client.publish(topicSubject(topic), body, {
					expect: { streamName: stream },
					timeout: timeoutMs,
					...deduplicated,
				});
				return;
			} catch (cause) {
				if (!duplicateInProcess(cause))
					throw await this.publishFailure(session, stream, eventId, cause);

				await elapsed(IN_PROCESS_RETRY_DELAY_MS, this.instance.clock);
				timeoutMs =
					PUBLISH_REQUEST_TIMEOUT_MS -
					(this.instance.clock.monotonicNow() - startedAt);
				if (timeoutMs <= 0)
					throw await this.publishFailure(session, stream, eventId, cause);
				if (!session.state.connected)
					throw new PublishRefusedError("disconnected", eventId);
			}
		}
	}

	/** The error a publish that failed with `cause` rejects with, once what it sent has left the client. */
	private async publishFailure(
		session: Session,
		stream: string,
		eventId: EventId,
		cause: unknown,
	): Promise<unknown> {
		if (deniedPermission(cause))
			return new PublishRejectedError("permission", eventId, cause);
		if (reachedStreamLimit(cause))
			return new PublishRefusedError("full", eventId, cause);
		if (foundNoStream(cause)) {
			if (await streamIsMissing(session.manager.streams, stream))
				return new PublishRejectedError("lost", eventId, cause);
			return new PublishRefusedError("unavailable", eventId, cause);
		}

		await outboundSettled(session.connection);
		return cause;
	}

	async consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return activateConsumer(
			await this.prepare(
				sub,
				{ leaseMs: sub.leaseMs, removesAcknowledged: false },
				deliver,
			),
		);
	}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal = new AbortController().signal,
	): Promise<PreparedConsumer> {
		const session = this.open();
		const routes = await untilAborted(this.routes(session, sub), signal);
		return new NatsConsumer({
			sub,
			terms,
			deliver,
			routes,
			connection: session.state,
			instance: this.instance,
			flush: () => session.connection.flush(),
			parking: new NatsParkingPublisher(
				session.client,
				session.manager.streams,
			),
			deletePosition: () => this.topology.deleteOwnPosition(sub),
		});
	}

	private async routes(session: Session, sub: Subscription): Promise<Routes> {
		const topic = await this.route(session, topicStreamName(sub.topic), sub);
		if (sub.delivery === DeliveryMode.Broadcast)
			return { topic: { source: topic.consumer, origin: topic.origin } };

		const redrive = await this.route(
			session,
			redriveStreamName(sub.topic),
			sub,
		);
		return {
			topic: { source: topic.consumer, origin: topic.origin },
			redrive: {
				source: new NoWaitPullSource({
					connection: session.connection,
					consumer: redrive.consumer,
					subject: pullSubject({
						stream: redrive.origin.stream,
						consumer: consumerName(sub),
					}),
					clock: this.instance.clock,
				}),
				origin: redrive.origin,
			},
		};
	}

	private async route(
		session: Session,
		stream: string,
		sub: Subscription,
	): Promise<{ consumer: Consumer; origin: StreamOrigin }> {
		const consumer = await untilAnswered(
			() =>
				session.client.consumers.get(
					stream,
					positionName(sub, this.instance.id),
				),
			this.instance.clock,
		);
		const { created } = await untilAnswered(
			() => session.manager.streams.info(stream),
			this.instance.clock,
		);
		return { consumer, origin: { stream, createdMs: Date.parse(created) } };
	}

	private async dialUntilConnected(signal: AbortSignal): Promise<void> {
		for (let failures = 0; ; failures++) {
			signal.throwIfAborted();
			const dialled = this.dial();
			try {
				this.session = await untilAborted(dialled, signal);
				this.probe.connected();
				return;
			} catch (cause) {
				if (signal.aborted) {
					this.closeOnArrival(dialled);
					throw signal.reason;
				}
				if (isPermanentDialError(cause)) throw cause;
			}
			await this.wait(reconnectDelayMs(this.instance.random, failures), signal);
		}
	}

	private async wait(delayMs: number, signal: AbortSignal): Promise<void> {
		const elapsed = Promise.withResolvers<void>();
		const cancel = this.instance.clock.after(delayMs, elapsed.resolve);
		try {
			await untilAborted(elapsed.promise, signal);
		} finally {
			cancel();
		}
	}

	private async dial(): Promise<Session> {
		const connection = await this.dialServer(
			connectionOptions(this.settings, this.instance.random),
		);
		const state = new NatsConnectionState(connection.status(), this.probe);
		try {
			return {
				connection,
				state,
				manager: await jetstreamManager(connection),
				client: jetstream(connection),
			};
		} catch (cause) {
			await connection.close();
			throw cause;
		}
	}

	private closeOnArrival(dialled: Promise<Session>): void {
		const closing = dialled
			.then((late) => late.connection.close())
			.catch((cause: unknown) => this.probe.abandonedConnectionFailed(cause))
			.finally(() => this.lateDials.delete(closing));
		this.lateDials.add(closing);
	}

	private open(): Session {
		if (!this.session) throw new NatsBrokerNotConnectedError();
		return this.session;
	}
}

/**
 * Waits until a publish whose outcome is unknown has left the client: a
 * flush round trip completes once the server has read everything sent
 * before it, and the client discards its outbound buffer, failing the
 * flush, when it dials again. A close settles nothing, so it ends the
 * wait too.
 */
async function outboundSettled(connection: NatsConnection): Promise<void> {
	await Promise.race([connection.flush(), connection.closed()]).catch(() => {});
}
