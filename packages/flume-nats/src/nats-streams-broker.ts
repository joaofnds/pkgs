import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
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
	observeFailure,
	PreparedConsumer,
	PublishAdmissionError,
	PublishOutcomeError,
	PublishReservation,
	PublishWindow,
	RetryDelayPolicy,
	RunningConsumer,
	Subscription,
	Topic,
	TopologyMismatchError,
	validateTopicFrame,
} from "@joaofnds/flume";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { TimeoutError } from "@nats-io/nats-core";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { BrokerProbe } from "./broker-probe";
import { ConsumerDrain } from "./consumer-drain";
import { ConsumerEndedError } from "./consumer-ended-error";
import {
	DELIVERY_GAP_READ_ATTEMPTS,
	DeliveryGapWatcher,
} from "./delivery-gap-watcher";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { jittered } from "./jitter";
import {
	addressFor,
	ConsumerAddress,
	durableAddressFor,
	expectedStreamHeaderBytes,
	natsReplayAddress,
	replayFrameBytes,
	streamFrameBytes,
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
import {
	NatsParkingDecisions,
	RetainedParkingError,
} from "./nats-parking-decisions";
import { isRejected } from "./nats-publish-rejection";
import { NatsPullRoutes } from "./nats-pull-routes";
import { NatsRecoveryPolicies } from "./nats-recovery-policies";
import { NatsReplacement } from "./nats-replacement";
import { NatsSession } from "./nats-session";
import { NatsTopology } from "./nats-topology";
import { NoopBrokerProbe } from "./noop-broker-probe";
import {
	NatsBrokerOptions,
	ResolvedNatsOptions,
	resolveOptions,
} from "./options";
import { ParkingSeats } from "./parking-seats";
import { PullReplyInbox } from "./pull-reply-inbox";

export class NatsStreamsBroker implements Broker {
	readonly publishWindow: PublishWindow;
	private connection?: NatsSession;
	private readonly replacement: NatsReplacement;
	private readonly recoveryPolicies: NatsRecoveryPolicies;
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
	private readonly retryDelays = new WeakMap<
		Subscription,
		(attempt: number) => number
	>();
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
		this.recoveryPolicies = new NatsRecoveryPolicies(
			options.managedReplacement !== undefined,
			(cause) => this.probe.policyFailed(cause),
		);
		this.replacement = new NatsReplacement(
			options.managedReplacement ?? {},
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

	observeConnectionRecovery(
		policy: Parameters<NatsRecoveryPolicies["observe"]>[0],
	) {
		return this.recoveryPolicies.observe(policy);
	}

	private connectionEnded(connection: NatsSession, cause: unknown): void {
		const error = cause ?? new ConsumerEndedError();
		const reason = natsConnectionFailure(cause);
		const eligible = reason === "exhausted" || reason === "refused";
		if (eligible) this.owner.stall();
		const permission = eligible
			? this.recoveryPolicies.decide(error, reason)
			: undefined;
		if (permission) {
			this.connection = undefined;
			const recover = this.replacement;
			const signal = this.revocation.signal;
			// The prior connection may own an OS lookup even after the SDK
			// declares its native retry budget exhausted.
			this.dialDebt = connection.close();
			this.recovering = recover
				.recover({
					cause: error,
					reason,
					owner: this.owner,
					signal,
					permission: permission.signal,
					install: (candidate) => {
						permission.finish();
						this.install(candidate);
						this.probe.reconnected();
					},
					predecessor: this.dialDebt,
				})
				.finally(permission.finish);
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
			this.replacement.connectionOwners(),
			eligible ? error : undefined,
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
				this.replacement.stop(),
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
		const settlementDeadline = origin
			? performance.now() + this.options.settlement.timeoutMs
			: Infinity;
		const transport = this.publishWindow.transport(2 * frameBytes, staged);
		const remainingMs = () =>
			Math.min(
				transport.remainingMs(),
				Math.max(0, Math.ceil(settlementDeadline - performance.now())),
			);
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
					remainingMs,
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

			const timeout = remainingMs();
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
			if (!remainingMs())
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
		if (
			member.execution.source.leaseMs === "override" &&
			member.execution.leaseMs !== this.options.ackWait
		)
			throw new TopologyMismatchError(
				"nats.ackWait",
				"the subscription's effective lease",
			);
		if (
			this.options.concurrency !== undefined &&
			member.execution.source.slots === "override" &&
			member.execution.slots !== this.options.concurrency
		)
			throw new TopologyMismatchError(
				"nats.concurrency",
				"the subscription's explicit execution slots",
			);
		const retryDelay = this.retryDelayFor(sub, member.parking.key());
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
		let gaps: DeliveryGapWatcher | undefined;
		const watch =
			member.delivery === DeliveryMode.Broadcast
				? (delivered: number) =>
						(gaps ??= new DeliveryGapWatcher({
							stream: address.stream.name,
							durable: address.durable,
							delivered,
							attempts: DELIVERY_GAP_READ_ATTEMPTS,
							floor: (signal) => this.streamFloor(member, signal),
							pause: (signal) =>
								delay(
									jittered(this.options.idleHeartbeat, Math.random()),
									undefined,
									{
										signal,
									},
								),
							report: (gap) => this.probe.deliveryGap(gap),
						}))
				: undefined;
		const connection = this.connected();
		const handle = await this.bindExisting(
			connection,
			address,
			member,
			claim,
			watch,
			retryDelay,
			deliver,
			signal,
			false,
		);

		return this.replacement.register(
			handle,
			(candidate, attempt) =>
				this.bindExisting(
					candidate,
					address,
					member,
					claim,
					watch,
					retryDelay,
					deliver,
					attempt,
					true,
				),
			gaps,
		);
	}

	private async streamFloor(
		member: ManifestSubscription,
		signal: AbortSignal,
	): Promise<number> {
		const connection = this.connected();
		return connection.reinspect(signal, async () => {
			const inspector = connection.inspector(() => {
				signal.throwIfAborted();
				connection.requests.connectedSocket();
			});
			const { state } = await this.topology.inspectStream(
				inspector,
				member.topic,
			);
			return state.first_seq;
		});
	}

	private async bindExisting(
		connection: NatsSession,
		address: ConsumerAddress,
		member: ManifestSubscription,
		claim: NatsBroadcastClaim | undefined,
		watch: ((delivered: number) => DeliveryGapWatcher) | undefined,
		retryDelay: (attempt: number) => number,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal | undefined,
		replacement: boolean,
	): Promise<NatsConsumer> {
		const slots = this.options.concurrency ?? member.execution.slots;
		const replayAddress = natsReplayAddress(member, this.options.generation);
		const binding = this.options.admission.bind(member.parking.key(), {
			slots,
			handlerTimeoutMs: member.execution.handlerDeadlineMs,
			leaseMs: this.options.ackWait,
			settlementTimeoutMs: this.options.settlement.timeoutMs,
			frameBytes: Math.max(
				streamFrameBytes(address.topic, address.stream),
				replayFrameBytes(replayAddress.stream),
			),
		});
		if (binding.maxPullWaitMs <= 1000) {
			binding.close();
			throw new InvalidFlumeConfigurationError(
				"nats.pull.expires",
				"more than 1000 ms within the effective lease for the native minimum and request submission",
			);
		}
		try {
			let checked = connection.requests.connectedSocket();
			const inspect = async (socket: Socket, lifetime?: AbortSignal) => {
				const assertCurrent = () => {
					lifetime?.throwIfAborted();
					if (connection.requests.connectedSocket() !== socket)
						throw new BrokerNotConnectedError();
				};
				const inspector = connection.inspector(assertCurrent);
				await this.topology.inspectStream(inspector, member.parking);
				await this.topology.inspectStream(inspector, member.parking, "control");
				const descriptor = await this.topology.inspectConsumer(
					inspector,
					member,
				);
				const replay = await this.topology.inspectConsumer(
					inspector,
					member,
					"replay",
				);
				assertCurrent();
				if (claim)
					await claim.verify(
						connection,
						this.options.settlement.timeoutMs,
						assertCurrent,
					);
				assertCurrent();
				this.readyStreams.set(address.stream.name, socket);
				return { live: descriptor, replay };
			};
			const descriptor = await inspect(checked, signal);
			const gaps = watch?.(descriptor.live.delivered.stream_seq);
			let verification:
				| { socket: Socket; cancel: AbortController; result: Promise<void> }
				| undefined;
			const recheck = (owner: AbortSignal, force = false) => {
				owner.throwIfAborted();
				const current = connection.requests.connectedSocket();
				if (!force && current === checked) return;
				if (verification?.socket !== current) {
					verification?.cancel.abort(new BrokerNotConnectedError());
					const cancel = new AbortController();
					const lifetime = AbortSignal.any(
						signal ? [owner, signal, cancel.signal] : [owner, cancel.signal],
					);
					verification = {
						socket: current,
						cancel,
						result: connection
							.reinspect(lifetime, async () => {
								await inspect(current, lifetime);
								checked = current;
							})
							.finally(() => {
								if (verification?.socket === current) verification = undefined;
							}),
					};
				}
				return verification.result;
			};
			const inbox = new PullReplyInbox(
				connection.control,
				() => socketOf(connection.nc),
				(socket) => connection.requests.pullProgress(socket),
			);
			const pulls = jetstream(inbox.connection, {
				timeout: this.options.settlement.timeoutMs,
			});
			const durable = pulls.consumers.getConsumerFromInfo(descriptor.live);
			const replay = pulls.consumers.getConsumerFromInfo(descriptor.replay);
			const routes = new NatsPullRoutes(durable, replay, descriptor, (epoch) =>
				connection.reinspect(epoch, async () => {
					const live = await durable.info();
					epoch.throwIfAborted();
					return { live, replay: await replay.info() };
				}),
			);
			signal?.throwIfAborted();
			if (
				(!replacement && this.connection !== connection) ||
				connection.nc.isClosed()
			)
				throw new BrokerNotConnectedError();

			const seats = new ParkingSeats(
				slots,
				member.parkingRetry.maxPending,
				(socket, returns, deadline) => {
					const pinned = () => {
						if (
							this.connection !== connection ||
							connection.requests.connectedSocket() !== socket
						)
							throw new BrokerNotConnectedError();
						return connection;
					};
					return new NatsParkingDecisions(
						this.topology,
						member,
						pinned,
						this.options.settlement.timeoutMs,
					).returnGrants(returns, deadline);
				},
			);
			const handle = new NatsConsumer(
				{
					address,
					replayAddress,
					open: async (owner) => {
						await recheck(owner);
						return new ConsumerDrain({
							binding,
							slots,
							idleHeartbeat: this.options.idleHeartbeat,
							inbox,
							durable,
							select: (count, epoch) => routes.next(count, epoch),
							connection: connection.lifecycle,
							verifiedSocket: async (force) => {
								await recheck(owner, force);
								return connection.requests.connectedSocket();
							},
							report: (error, point, replay) =>
								this.probe.deliveryFailed({
									...observeFailure(error),
									...(error instanceof RetainedParkingError && {
										parkingRetained: true as const,
									}),
									subject: replay ? replayAddress.subject : address.subject,
									durable: address.durable,
									...point,
								}),
							atPendingLimit: (epoch, route) =>
								connection.reinspect(epoch, async () => {
									epoch.throwIfAborted();
									const info = await (route ? replay : durable).info();
									return (
										info.num_pending > 0 &&
										info.config.max_ack_pending !== undefined &&
										info.config.max_ack_pending > 0 &&
										info.num_ack_pending >= info.config.max_ack_pending
									);
								}),
							reportStall: (reason) =>
								this.probe.consumerStalled({
									subject: address.subject,
									durable: address.durable,
									reason,
									occurrences: 1,
								}),
							observe: gaps && ((sequence) => void gaps.observe(sequence)),
						});
					},
					recheck,
					verified: () =>
						!checked.destroyed && checked === socketOf(connection.nc),
					deliver,
					connection: connection.lifecycle,
					generation: this.options.generation,
					settlementFor: (msg, revoked, execution, replay) => {
						const origin = inbox.originFor(msg);
						const socket = origin?.socket;
						const guarded = () => {
							execution.assertCanSettle();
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
						const disposition = new NatsParkingDecisions(
							this.topology,
							member,
							guarded,
							this.options.settlement.timeoutMs,
							(incident) => this.probe.parkingStalled(incident),
							seats,
						).delivery(
							{ route: replay ?? "live", position: String(msg.seq) },
							msg.data,
							msg.info.deliveryCount,
							origin?.reply,
						);
						return {
							disposition,
							park: async (destination, frame) => {
								try {
									guarded();
								} catch (cause) {
									throw new PublishOutcomeError("refused", cause);
								}
								try {
									await disposition.park(destination, frame);
								} catch (cause) {
									if (cause instanceof PublishOutcomeError) throw cause;
									throw new PublishOutcomeError("refused", cause);
								}
							},
							ack: () => {
								guarded();
								return connection.requests
									.control(async () => {
										const ms = this.options.settlement.timeoutMs;
										const deadline = performance.now() + ms;
										const confirmed = await msg.ackAck({ timeout: ms });
										if (performance.now() >= deadline) throw new TimeoutError();

										return confirmed;
									})
									.then(async (confirmed) => {
										if (confirmed) await disposition.forget().catch(() => {});
										return confirmed;
									});
							},
							nack: async (delayMs) => {
								guarded();
								if (!origin) throw new BrokerNotConnectedError();
								// JetStream accepts the negative acknowledgement before replying.
								// A timeout leaves its durable retry schedule unknown to the caller.
								const delay = delayMs ?? retryDelay(msg.info.deliveryCount);
								if (
									!Number.isSafeInteger(delay) ||
									delay < 1 ||
									delay > member.retryDelay.maximumMs
								)
									throw new InvalidFlumeConfigurationError(
										"nats.nack.delayMs",
										"within the subscription retry cap",
									);
								await connection.requests.control(async () => {
									guarded();
									const timeout = this.options.settlement.timeoutMs;
									const deadline = performance.now() + timeout;
									const response = await connection.nc.request(
										origin.reply,
										`-NAK ${JSON.stringify({ delay: delay * 1_000_000 })}`,
										{ timeout },
									);
									if (performance.now() >= deadline) throw new TimeoutError();
									if (response.data.length || response.headers?.hasError)
										throw new Error(
											"unexpected negative acknowledgement reply",
										);
								});
								await disposition.release().catch(() => {});
							},
						};
					},
					connectionClosed: () => connection.nc.isClosed(),
					release: () => {
						binding.close();
						this.running.delete(handle);
					},
				},
				this.probe,
				this.options,
			);
			this.running.add(handle);
			return handle;
		} catch (error) {
			binding.close();
			throw error;
		}
	}

	private retryDelayFor(sub: Subscription, owner: string) {
		const existing = this.retryDelays.get(sub);
		if (existing) return existing;
		const policy = new RetryDelayPolicy(sub.retryDelay, {
			backoff: sub.backoff,
			onBackoffFallback: (reason) =>
				this.probe.retryFallback({ owner, reason }),
		});
		const delay = (attempt: number) => policy.delay(owner, attempt);
		this.retryDelays.set(sub, delay);
		return delay;
	}

	private connected(): NatsSession {
		if (!this.connection) throw new BrokerNotConnectedError();
		return this.connection;
	}
}
