import { Socket } from "node:net";
import {
	activateConsumer,
	Broker,
	Bytes,
	ConsumerBindingError,
	ConsumerLifetime,
	ConsumerObservation,
	DeliveredMessage,
	DeliveryMode,
	InvalidFlumeConfigurationError,
	ManifestSubscription,
	PreparedConsumer,
	PublishAdmissionError,
	PublishOutcomeError,
	PublishReservation,
	PublishWindow,
	RunningConsumer,
	Subscription,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import {
	JetStreamApiError,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { TimeoutError } from "@nats-io/nats-core";
import { RequestError } from "@nats-io/transport-node";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { BrokerProbe } from "./broker-probe";
import { consumeOptionsFor } from "./consume-options";
import { ConsumerEndedError } from "./consumer-ended-error";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import {
	addressFor,
	ConsumerAddress,
	durableAddressFor,
	expectedStreamHeaderBytes,
} from "./nats-address";
import {
	NatsBroadcastClaim,
	NatsBroadcastGrant,
	registeredGrants,
} from "./nats-broadcast-grant";
import { NatsConsumer } from "./nats-consumer";
import { socketOf, startDial } from "./nats-dial";
import {
	natsConnectionFailure,
	natsFailureReason,
} from "./nats-failure-reason";
import { NatsReplacement } from "./nats-replacement";
import { NatsSession } from "./nats-session";
import { NatsTopology } from "./nats-topology";
import { NoopBrokerProbe } from "./noop-broker-probe";
import {
	NatsBrokerOptions,
	ResolvedNatsOptions,
	resolveOptions,
} from "./options";
import { PullReplyInbox } from "./pull-reply-inbox";

export class NatsStreamsBroker implements Broker {
	readonly publishWindow: PublishWindow;
	private connection?: NatsSession;
	private readonly replacement?: NatsReplacement;
	private revocation = new AbortController();
	private recovering?: Promise<void>;
	private dialDebt?: Promise<void>;
	private readonly readyStreams = new Map<string, Socket>();
	private readonly registration?: NatsTopology;
	private readonly grants: ReadonlyMap<string, NatsBroadcastGrant>;

	private get topology(): NatsTopology {
		if (!this.registration)
			throw new InvalidFlumeConfigurationError(
				"nats.topology",
				"committed registration receipts",
			);
		return this.registration;
	}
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
		this.registration = options.topology;
		this.grants = registeredGrants(options.broadcastGrants);
		this.publishWindow = new PublishWindow(this.options.transport);
		this.probe = new GuardedBrokerProbe(probe);
		if (options.managedReplacement !== undefined)
			this.replacement = new NatsReplacement(
				options.managedReplacement,
				this.options,
				this.probe,
			);
	}

	get transportSettings() {
		return this.options.transport.effective;
	}

	get lifetime(): ConsumerObservation {
		return this.owner.observation;
	}

	connect(): Promise<void> {
		if (this.closed && this.dialDebt)
			return Promise.reject(new BrokerNotConnectedError());

		if (this.closed) {
			this.owner = new ConsumerLifetime("starting");
			this.revocation = new AbortController();
			this.closed = false;
			this.closing = undefined;
		}
		if (this.closing || this.owner.state.status === "terminal")
			return Promise.reject(new BrokerNotConnectedError());

		this.opening ??= this.open();
		return this.opening;
	}

	private async open(): Promise<void> {
		let connection: NatsSession | undefined;
		try {
			const dial = startDial(
				this.options.nats,
				this.revocation.signal,
				this.options.nats.timeout ?? 20_000,
			);
			this.dialDebt = dial.retired;
			void dial.retired.then(
				() => {
					if (this.dialDebt === dial.retired) this.dialDebt = undefined;
				},
				() => {},
			);
			const nc = await dial.result;
			connection = await NatsSession.open(
				nc,
				this.options,
				this.probe,
				this.revocation.signal,
			);
			this.revocation.signal.throwIfAborted();
			this.install(connection);
			this.probe.connected();
		} catch (cause) {
			await connection?.close();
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

	private install(connection: NatsSession): void {
		this.connection = connection;
		const owner = this.owner;
		const { nc, requests, lifecycle } = connection;
		lifecycle.subscribe({
			disconnected: () => {
				this.readyStreams.clear();
				requests.retireClosedSockets();
				owner.stall();
			},
			reconnected: () => {
				requests.retireClosedSockets();
				owner.resume();
			},
		});
		void lifecycle.watch(nc);
		void nc.closed().then((cause) => {
			requests.retireClosedSockets();
			if (this.connection === connection && !this.closing)
				this.connectionEnded(connection, cause);
		});
		owner.resume();
	}

	private connectionEnded(connection: NatsSession, cause: unknown): void {
		const error = cause ?? new ConsumerEndedError();
		const reason = natsConnectionFailure(cause);
		if (this.replacement && reason === "exhausted") {
			this.connection = undefined;
			this.owner.stall();
			const recover = this.replacement;
			const signal = this.revocation.signal;
			// The prior connection may own an OS lookup even after the SDK
			// declares its native retry budget exhausted.
			this.dialDebt = connection.close();
			this.recovering = recover.recover(
				cause,
				this.owner,
				signal,
				(candidate) => {
					this.install(candidate);
					this.probe.reconnected();
				},
				this.dialDebt,
			);
			const debt = this.dialDebt;
			void debt.then(
				() => {
					if (this.dialDebt === debt) this.dialDebt = undefined;
				},
				() => {},
			);
			return;
		}

		NatsConsumer.connectionLost(
			this.running,
			this.owner,
			reason,
			error,
			this.replacement?.connectionOwners(),
		);
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;

		this.closed = false;
		this.revocation.abort();
		this.owner.drain();
		const work = this.shutdown();
		this.closing = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new TimeoutError()),
				Math.min(
					this.options.nats.timeout ?? Infinity,
					this.options.settlement.timeoutMs,
				),
			);
			work.then(resolve, reject).finally(() => clearTimeout(timer));
		});
		return this.closing;
	}

	private async shutdown(): Promise<void> {
		const connection = this.connection;
		this.connection = undefined;
		connection?.requests.flush();
		const stops = [...this.running].map(async (consumer) => consumer.stop());
		try {
			const results = await Promise.allSettled([
				...stops,
				connection?.close(),
				this.replacement?.stop(),
				this.recovering,
				this.dialDebt,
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

	publish(
		topic: Topic,
		body: Bytes,
		staged?: PublishReservation,
	): Promise<void> {
		return this.publishConfirmed(topic, body, staged);
	}

	private async publishConfirmed(
		topic: Topic,
		body: Bytes,
		staged?: PublishReservation,
		origin?: () => NatsSession,
	): Promise<void> {
		let address: ReturnType<typeof addressFor>;
		try {
			address = addressFor(topic, this.options.generation);
			validateTopicFrame(topic, body);
		} catch (cause) {
			throw new PublishOutcomeError("refused", cause);
		}
		const { stream, subject } = address;
		// The adapter snapshot and the SDK's packed HPUB frame can coexist.
		// The fixed allowance covers HPUB lengths, the NATS/1.0 header,
		// expected-stream header name, reply inbox tokens and a control PING.
		const frameBytes =
			body.byteLength +
			stream.name.length +
			subject.length +
			Buffer.byteLength(this.options.nats.inboxPrefix ?? "_INBOX") +
			160;
		const transport = this.publishWindow.transport(2 * frameBytes, staged);
		// Bootstrap requests spend the publishing operation's credit too. Keep it
		// until all of its SDK requests and socket writes have retired.
		let owners = 1;
		const release = () => {
			if (--owners === 0) transport.release();
		};
		let submitted = false;
		try {
			const connection = origin ? origin() : this.connected();
			const socket = connection.requests.connectedSocket();
			// max_payload includes the encoded headers but excludes the HPUB line.
			const headerBytes = expectedStreamHeaderBytes(stream);
			if (
				body.byteLength + headerBytes >
				(connection.nc.info?.max_payload ?? 0)
			)
				throw new PublishOutcomeError(
					"refused",
					new Error("frame exceeds NATS max_payload"),
				);

			const bytes = Uint8Array.from(body);
			const admit = <T>(start: () => Promise<T>): Promise<T> => {
				owners++;
				return connection.requests.run(start, release);
			};
			if (this.readyStreams.get(stream.name) !== socket) {
				const scoped = connection.requests.boundedConnection(
					transport.remainingMs,
					admit,
				);
				const admin = await jetstreamManager(scoped, { checkAPI: false });
				await this.topology.inspectStream(admin, topic);
				if (
					this.connection !== connection ||
					connection.requests.connectedSocket() !== socket
				)
					throw new BrokerNotConnectedError();
				this.readyStreams.set(stream.name, socket);
			}

			const timeout = transport.remainingMs();
			if (!timeout) throw new PublishAdmissionError("deadline");

			const ack = await admit(() => {
				origin?.();
				submitted = true;
				return connection.js.publish(subject, bytes, {
					timeout,
					retries: 1,
					expect: { streamName: stream.name },
				});
			});
			if (!transport.remainingMs())
				throw new PublishOutcomeError("unknown", new TimeoutError());

			if (
				ack.stream !== stream.name ||
				ack.duplicate ||
				!Number.isSafeInteger(ack.seq) ||
				ack.seq < 1
			)
				throw new PublishOutcomeError(
					"unknown",
					new Error(
						"JetStream did not confirm a new record in the expected stream",
					),
				);
		} catch (cause) {
			if (cause instanceof PublishOutcomeError) throw cause;

			const rejected = isRejected(cause);
			throw new PublishOutcomeError(
				submitted ? (rejected ? "rejected" : "unknown") : "refused",
				cause,
			);
		} finally {
			release();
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
		const member = this.topology.manifest.requireSubscription(
			sub,
			this.options.instanceId,
		);
		let claim: NatsBroadcastClaim | undefined;
		if (member.delivery === DeliveryMode.Broadcast) {
			const grant = this.grants.get(member.parking.key());
			if (!grant)
				throw new ConsumerBindingError(
					"refused",
					new Error("missing broadcast grant"),
				);
			claim = new NatsBroadcastClaim(
				this.topology,
				member,
				grant,
				this.options.nats.user,
			);
		}
		const address = durableAddressFor(
			member,
			this.options.generation,
			member.instanceId,
		);
		const connection = this.connected();
		const handle = await this.bindExisting(
			connection,
			address,
			member,
			claim,
			deliver,
			signal,
			false,
		);
		if (!this.replacement) return handle;

		return this.replacement.register(handle, (candidate, attempt) =>
			this.bindExisting(
				candidate,
				address,
				member,
				claim,
				deliver,
				attempt,
				true,
			),
		);
	}

	private async bindExisting(
		connection: NatsSession,
		address: ConsumerAddress,
		member: ManifestSubscription,
		claim: NatsBroadcastClaim | undefined,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal | undefined,
		replacement: boolean,
	): Promise<NatsConsumer> {
		let checked = connection.requests.connectedSocket();
		const inspect = async (socket: Socket) => {
			await this.topology.inspectStream(connection.jsm, member.parking);
			const descriptor = await this.topology.inspectConsumer(
				connection.jsm,
				member,
			);
			if (claim)
				await claim.verify(
					connection,
					this.options.settlement.timeoutMs,
					signal,
				);
			if (connection.requests.connectedSocket() !== socket)
				throw new BrokerNotConnectedError();
			this.readyStreams.set(address.stream.name, socket);
			return descriptor;
		};
		const descriptor = await inspect(checked);
		let verification: { socket: Socket; result: Promise<void> } | undefined;
		const recheck = (force = false) => {
			const current = connection.requests.connectedSocket();
			if (!force && current === checked) return;
			if (verification?.socket !== current) {
				verification = {
					socket: current,
					result: connection
						.reinspect(async () => {
							if (
								connection.requests.connectedSocket() !== current ||
								signal?.aborted
							)
								throw new BrokerNotConnectedError();
							await inspect(current);
							checked = current;
						})
						.finally(() => {
							if (verification?.socket === current) verification = undefined;
						}),
				};
			}
			return verification.result;
		};
		const inbox = new PullReplyInbox(connection.control, () =>
			socketOf(connection.nc),
		);
		const pulls = jetstream(inbox.connection, {
			timeout: this.options.settlement.timeoutMs,
		});
		const durable = pulls.consumers.getConsumerFromInfo(descriptor);
		signal?.throwIfAborted();
		if (
			(!replacement && this.connection !== connection) ||
			connection.nc.isClosed()
		)
			throw new BrokerNotConnectedError();

		const handle = new NatsConsumer(
			{
				address,
				open: async () => {
					await recheck();
					// Flume verifies the full registration on reconnect and on missed
					// heartbeats. A second SDK INFO per durable races the same control slots.
					return durable.consume({
						...consumeOptionsFor(this.options),
						bind: true,
					});
				},
				recheck,
				verified: () =>
					!checked.destroyed && checked === socketOf(connection.nc),
				deliver,
				connection: connection.lifecycle,
				revoked: inbox.revoked,
				settlementFor: (msg, revoked) => {
					const socket = inbox.socketFor(msg);
					const guarded = () => {
						if (
							revoked.aborted ||
							this.connection !== connection ||
							!socket ||
							socket.destroyed ||
							socket !== socketOf(connection.nc)
						)
							throw new BrokerNotConnectedError();
						return connection;
					};
					return {
						park: async (destination, frame) => {
							if (!member.parking.equals(destination))
								throw new PublishOutcomeError(
									"refused",
									new Error(
										"parking destination differs from the enrolled member",
									),
								);
							await this.publishConfirmed(
								member.parking,
								frame,
								undefined,
								guarded,
							);
						},
						ack: () => {
							guarded();
							return connection.requests.control(async () => {
								const ms = this.options.settlement.timeoutMs;
								const deadline = performance.now() + ms;
								const confirmed = await msg.ackAck({ timeout: ms });
								if (performance.now() >= deadline) throw new TimeoutError();

								return confirmed;
							});
						},
						nack: () => {
							guarded();
							return connection.requests.control(async () => {
								msg.nak();
							}, true);
						},
					};
				},
				connectionClosed: () => connection.nc.isClosed(),
				release: () => this.running.delete(handle),
			},
			this.probe,
			this.options,
		);
		this.running.add(handle);
		return handle;
	}

	private connected(): NatsSession {
		if (!this.connection) throw new BrokerNotConnectedError();
		return this.connection;
	}
}

// the client reports a subject no stream binds as JetStream being off, with
// the server's no-responders reply as the cause
function isRejected(error: unknown): boolean {
	if (error instanceof JetStreamApiError) {
		// 10077 is a general storage error. Only capacity refusals establish
		// that the record did not enter the stream.
		return (
			error.code === 10060 ||
			(error.code === 10077 &&
				(error.message === "maximum messages exceeded" ||
					error.message === "maximum bytes exceeded"))
		);
	}

	return (
		error instanceof Error &&
		error.cause instanceof RequestError &&
		error.cause.isNoResponders()
	);
}
