import {
	activateConsumer,
	Broker,
	Bytes,
	ConsumerBindingError,
	ConsumerFailureReason,
	ConsumerLifetime,
	ConsumerObservation,
	DeliveredMessage,
	DeliveryAdmission,
	InvalidFlumeConfigurationError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	type ManifestSubscription,
	PreparedConsumer,
	PublishOutcomeError,
	PublishReservation,
	PublishWindow,
	RunningConsumer,
	Subscription,
	Topic,
	TopologyMismatchError,
	validateTopicFrame,
} from "@joaofnds/flume";
import { Throughput } from "@joaofnds/throughput";
import { ErrorReply } from "redis";

import { BrokerAlreadyConnectedError } from "./broker-already-connected-error";
import { BrokerClosedError } from "./broker-closed-error";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { BrokerProbe } from "./broker-probe";
import { BrokerSaturation } from "./broker-saturation";
import { ClientLifecycle } from "./client-lifecycle";
import { createReadClient, watchTermination, whileOpening } from "./clients";
import { checkConsumeStart, StartCheckClient } from "./consume-start-check";
import { ConsumerLoop } from "./consumer-loop";
import { ConsumerHandle, ConsumerRegistry } from "./consumer-registry";
import { ConsumerSaturation } from "./consumer-saturation";
import { DeliveryGapDetector } from "./delivery-gap-detector";
import { asBrokerError, commandFailure, routeFailure } from "./errors";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { MaintenanceSweep } from "./maintenance-sweep";
import { NoopBrokerProbe } from "./noop-broker-probe";
import {
	RedisStreamsBrokerOptions,
	ResolvedOptions,
	resolveOptions,
} from "./options";
import { RedisAddresses } from "./redis-addresses";
import { RedisBroadcastAdmissions } from "./redis-broadcast-authority";
import { RedisCommandLane } from "./redis-command-lane";
import { RedisCommandRefused } from "./redis-command-refused";
import { RedisConnection } from "./redis-connection";
import { withRedisDeadline } from "./redis-deadline";
import { RedisHandles } from "./redis-handles";
import { RedisParkingDisposition } from "./redis-parking-disposition";
import { parkingRecordKey, parkingStripeKey } from "./redis-parking-keys";
import {
	getBinary,
	getParkingRow,
	parkingSlots,
	redisNow,
	transaction,
} from "./redis-parking-native";
import { RedisParkingTransport } from "./redis-parking-transport";
import { publishRedisFrame } from "./redis-publish";
import { RedisReaderRecovery } from "./redis-reader-recovery";
import {
	RedisRegistration,
	RedisTopologyClient,
	streamId,
} from "./redis-registration";
import { RedisSocketRegistration } from "./redis-socket-registration";
import { systemTimer } from "./system-timer";
import { Timer } from "./timer";

import { UnsupportedRetryDelayError } from "./unsupported-retry-delay-error";

export class RedisStreamsBroker implements Broker {
	readonly publishWindow: PublishWindow;
	private readonly options: ResolvedOptions;
	private readonly admission: DeliveryAdmission;
	private readonly readers: RedisReaderRecovery;
	private readonly registration: RedisRegistration;
	private readonly broadcast: RedisBroadcastAdmissions;
	private readonly addresses: RedisAddresses;
	private readonly createThroughput: () => Throughput;
	private readonly throughput: Throughput;
	private readonly probe: BrokerProbe<unknown>;
	private connection?: RedisConnection;
	private health = new ConsumerLifetime("starting");
	private closing?: Promise<void>;
	private lifecycle?: ClientLifecycle;
	private readonly healthChecks: MaintenanceSweep;
	private readonly consumers = new ConsumerRegistry<ConsumerLoop>();
	private readonly timer: Timer = systemTimer;

	constructor(
		options: RedisStreamsBrokerOptions,
		probe: BrokerProbe = new NoopBrokerProbe(),
		throughput: () => Throughput = () => new Throughput(60, 1000),
	) {
		this.options = resolveOptions(options);
		const { admission = DeliveryAdmission.shared } = options;
		if (!(admission instanceof DeliveryAdmission))
			throw new InvalidFlumeConfigurationError(
				"redis.admission",
				"a DeliveryAdmission replica owner",
			);
		this.admission = admission;
		this.publishWindow = new PublishWindow(this.options.transport);
		this.readers = new RedisReaderRecovery(
			this.options.redis,
			this.timer,
			options.managedReplacement,
		);
		this.registration = new RedisRegistration(
			options.manifest,
			options.registration.authority,
			this.options.reclaim,
		);
		if (
			options.registration.generation !== options.manifest.generation ||
			options.registration.revision !== this.registration.revision
		)
			throw new InvalidFlumeConfigurationError(
				"redis.registration",
				"the trusted receipt for this generation and reclaim policy",
			);
		this.broadcast = new RedisBroadcastAdmissions(
			this.registration,
			options.broadcastGrants,
		);
		this.addresses = new RedisAddresses(this.options.generation);
		this.createThroughput = throughput;
		this.throughput = throughput();
		this.probe = new GuardedBrokerProbe(probe);

		this.healthChecks = new MaintenanceSweep(
			() => this.checkHeldGroups(),
			(error) => this.probe.healthCheckFailed(error),
			this.options.healthCheckInterval,
			this.timer,
		);
	}

	get transportSettings() {
		return this.options.transport.effective;
	}

	get lifetime(): ConsumerObservation {
		return this.health.observation;
	}

	async connect(): Promise<void> {
		if (this.connection) throw new BrokerAlreadyConnectedError();

		if (
			this.health.state.status === "terminal" ||
			this.health.state.status === "stopped"
		)
			this.health = new ConsumerLifetime("starting");
		this.closing = undefined;
		const handles = new RedisHandles(this.timer);
		const inspect = async (candidate: RedisTopologyClient) => {
			await this.registration.verifyRoutes(candidate);
			for (const loop of this.consumers) await loop.verifyMember(candidate);
		};
		let control: RedisCommandLane;
		let publisher: RedisCommandLane;
		try {
			control = new RedisCommandLane(
				this.options.redis,
				this.options.settlement.maxCount,
				this.options.settlement.timeoutMs,
				inspect,
				this.timer,
				handles.reserve(),
			);
			const options = this.options.redis;
			publisher = new RedisCommandLane(
				{ ...options, name: options.name && `publish:${options.name}` },
				this.publishWindow.limits.maxCount,
				this.publishWindow.limits.timeoutMs,
				inspect,
				this.timer,
				handles.reserve(),
			);
		} catch {
			// The SDK can include the credential-bearing URL in configuration errors.
			const error = new InvalidFlumeConfigurationError(
				"redis",
				"valid Redis connection options with compatible URL and TLS settings",
			);
			this.health.fail("refused", error, "connection");
			throw error;
		}
		const connection = new RedisConnection(
			control,
			publisher,
			this.health,
			this.options.settlement.maxCount,
			handles,
		);
		this.connection = connection;
		this.lifecycle = new ClientLifecycle(this.probe);
		let attached = false;
		const verify = (lane: RedisCommandLane) =>
			withRedisDeadline(
				this.timer,
				"Redis route verification deadline elapsed",
				this.publishWindow.limits.timeoutMs,
				[connection.signal],
				(signal) => lane.registration.verify(signal),
			);
		const ready = () => {
			if (
				!attached ||
				connection.signal.aborted ||
				!control.client.isReady ||
				!publisher.client.isReady
			)
				return;

			const current = [control.sockets.current(), publisher.sockets.current()];
			void Promise.all([verify(control), verify(publisher)]).then(
				() => {
					if (
						connection.signal.aborted ||
						current[0] !== control.sockets.current() ||
						current[1] !== publisher.sockets.current()
					)
						return;
					connection.lifetime.resume();
					for (const loop of this.consumers) loop.refreshHealth();
				},
				(error) => {
					if (
						connection.signal.aborted ||
						current[0] !== control.sockets.current() ||
						current[1] !== publisher.sockets.current()
					)
						return;

					const reason = routeFailure(error);
					if (reason) ended(reason, error);
					else for (const socket of current) socket?.socket.destroy(error);
				},
			);
		};
		const reconnecting = () => {
			if (connection.signal.aborted) return;

			connection.lifetime.stall();
			for (const loop of this.consumers) loop.refreshHealth();
		};
		const ended = (reason: ConsumerFailureReason, error: unknown) => {
			if (connection.signal.aborted) return;

			const active = connection.lifetime.state.status !== "starting";
			connection.revoke();
			const affected = [...this.consumers];
			ConsumerLifetime.failConnection(
				[connection.lifetime, ...affected.map((loop) => loop.lifetime)],
				reason,
				error,
			);
			for (const loop of affected) loop.ended(error);
			if (active) void this.close().catch(() => {});
		};
		this.lifecycle.watch(control.client, { ready, reconnecting, ended }, () =>
			control.sockets.revoke(),
		);
		publisher.client.on("ready", ready);
		publisher.client.on("reconnecting", reconnecting);
		watchTermination(publisher.client, ended, () => publisher.sockets.revoke());
		return withRedisDeadline(
			this.timer,
			"Redis connect deadline elapsed",
			this.publishWindow.limits.timeoutMs,
			[],
			async (deadline) => {
				try {
					await connection.track(async (shutdown) => {
						const signal = AbortSignal.any([shutdown, deadline]);
						await Promise.all([control.open(signal), publisher.open(signal)]);
						await Promise.all([verify(control), verify(publisher)]);
						signal.throwIfAborted();
						if (
							!control.registration.current() ||
							!publisher.registration.current()
						)
							throw new RedisCommandRefused(
								"Redis sockets changed before broker activation",
							);
						attached = true;
						connection.lifetime.resume();
						this.throughput.start();
						this.healthChecks.start();
					});
				} catch (error) {
					if (this.connection !== connection) throw error;

					if (!this.closing) {
						connection.lifetime.fail(
							commandFailure(error) ?? "failed",
							error,
							"connection",
						);
					}
					try {
						await this.close();
					} catch (cleanup) {
						throw new AggregateError(
							[error, cleanup],
							"Redis connection and rollback failed",
							{ cause: error },
						);
					}
					throw error;
				}
			},
		);
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;

		const connection = this.connection;
		if (!connection) {
			this.health.stop();
			return Promise.resolve();
		}

		const barrier = Promise.withResolvers<void>();
		this.closing = barrier.promise;
		// Keep the connection installed until every physical resource retires.
		// An uncooperative DNS resolver can outlive the caller's shutdown budget.
		const disarm = this.timer.after(this.options.settlement.timeoutMs, () =>
			barrier.reject(new Error("Redis shutdown deadline elapsed")),
		);
		connection.lifetime.drain();
		this.lifecycle?.stop();
		connection.revoke();
		void this.closeConnection(connection)
			.finally(() => {
				this.connection = undefined;
				disarm();
			})
			.then(barrier.resolve, barrier.reject);
		return barrier.promise;
	}

	private async closeConnection(connection: RedisConnection): Promise<void> {
		const operations = [
			connection.publisher.close(),
			this.healthChecks.stop(),
			this.consumers.stopAll(),
			connection.settled(),
			Promise.resolve().then(() => this.throughput.stop()),
		];
		const disarm = this.timer.after(this.options.settlement.timeoutMs, () => {
			void connection.control.close();
		});
		try {
			const results = await Promise.allSettled(operations);
			const failures = results.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			);
			if (failures.length)
				throw new AggregateError(failures, "Redis shutdown failed");
		} finally {
			disarm();
			await connection.control.close();
			connection.lifetime.stop();
		}
	}

	async publish(
		topic: Topic,
		body: Bytes,
		staged?: PublishReservation,
	): Promise<void> {
		let connection: RedisConnection;
		let stream: string;
		try {
			validateTopicFrame(topic, body);
			this.registration.manifest.partition(topic);
			stream = this.addresses.stream(topic);
			connection = this.requireConnection();
		} catch (cause) {
			throw new PublishOutcomeError("refused", cause);
		}
		await publishRedisFrame(
			connection.publisher,
			this.publishWindow,
			stream,
			body,
			{ staged },
		);
	}

	async consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return activateConsumer(await this.prepare(sub, deliver));
	}

	async prepare(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
		allowReaderReplacement?: (cause: unknown) => boolean,
	): Promise<PreparedConsumer> {
		const connection = this.requireConnection();
		return withRedisDeadline(
			this.timer,
			"Redis bind deadline elapsed",
			this.options.settlement.timeoutMs,
			signal ? [connection.signal, signal] : [connection.signal],
			(stop) =>
				connection.track(() =>
					this.bind(connection, sub, deliver, stop, allowReaderReplacement),
				),
		);
	}

	private async bind(
		connection: RedisConnection,
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
		allowReaderReplacement?: (cause: unknown) => boolean,
	): Promise<PreparedConsumer> {
		if (sub.backoff || sub.hasRetryDelayOverride)
			throw new UnsupportedRetryDelayError();
		const member = this.registration.manifest.requireSubscription(
			sub,
			this.options.instanceId,
		);
		const leaseMs = this.options.reclaim.minIdleTime;
		if (
			sub.execution.source.leaseMs === "override" &&
			sub.execution.leaseMs !== leaseMs
		)
			throw new TopologyMismatchError(
				"redis.subscription.execution.leaseMs",
				"the registered native reclaim.minIdleTime in milliseconds",
			);
		const stream = this.addresses.stream(sub.topic);
		const group = this.registration.group(member);
		const control = connection.control;
		const binding = this.admission.bind(member.parking.key(), {
			slots: member.execution.slots,
			handlerTimeoutMs: member.execution.handlerDeadlineMs,
			settlementTimeoutMs: this.options.settlement.timeoutMs,
			leaseMs,
			frameBytes: MAX_LIVE_FRAME_BYTES,
		});
		const handle = (() => {
			try {
				// The SDK requires whole milliseconds. Even a fraction of setup time
				// consumes one millisecond of the available blocking window.
				if (binding.maxPullWaitMs < 2)
					throw new InvalidFlumeConfigurationError(
						"redis.subscription.execution.leaseMs",
						"a lease leaving at least 2 ms of native pull time after reserving dispatch headroom",
					);
				return connection.handles.reserve();
			} catch (error) {
				binding.close();
				throw error;
			}
		})();
		const sockets = handle.sockets();
		const cancelDial = () => sockets.current()?.socket.destroy(signal.reason);
		signal.addEventListener("abort", cancelDial, { once: true });
		try {
			const checkWriters = connection.pinWriters();
			const claimant: RedisTopologyClient = {
				sendCommand: (args) => {
					signal.throwIfAborted();
					checkWriters();
					return control.run((writer) => writer.sendCommand(args));
				},
			};
			if (member.instanceId !== undefined)
				await new RedisSocketRegistration(
					control.client,
					control.sockets,
					(c) => this.registration.verifyMember(c, member),
				).verify(signal);
			const claimed =
				member.instanceId === undefined
					? undefined
					: await this.broadcast.claim(claimant, member);
			signal.throwIfAborted();
			const verify = async (reader: RedisTopologyClient) => {
				await this.registration.verifyMember(reader, member);
				await claimed?.(reader);
			};
			const readClient = createReadClient(sockets.options(this.options.redis));
			const registration = new RedisSocketRegistration(
				readClient,
				sockets,
				verify,
			);
			sockets.watch(readClient);
			await sockets.run(() =>
				whileOpening(
					readClient,
					signal,
					() => registration.verify(signal),
					() => sockets.revoke(),
				),
			);
			// A reader, publisher and control client can land on different restored endpoints.
			// Prove the member on both command lanes before exposing this binding.
			const lanes = [control, connection.publisher];
			await Promise.all(
				lanes.map((lane) =>
					new RedisSocketRegistration(lane.client, lane.sockets, verify).verify(
						signal,
					),
				),
			);
			// The control lane carries parking WATCH sequences, and this EXEC would
			// discard one. Nothing else uses the reader before its loop starts.
			const checked: StartCheckClient = {
				sendCommand: (args) => readClient.sendCommand(args),
				snapshot: (commands) => {
					const transaction = readClient.multi();
					for (const command of commands) transaction.addCommand(command);
					return transaction.exec();
				},
			};
			const replayStream = this.addresses.replay(member.parking);
			const start = await checkConsumeStart(
				checked,
				this.probe,
				this.options.consumerName,
				{
					live: { stream, group },
					replay: { stream: replayStream, group },
				},
			);
			const gaps =
				member.instanceId === undefined
					? undefined
					: new DeliveryGapDetector(start);
			checkWriters();
			if (!registration.current())
				throw new RedisCommandRefused(
					"Redis sockets changed during subscription registration",
				);
			signal.throwIfAborted();
			const loop = new ConsumerLoop({
				allowReaderReplacement,
				binding,
				topic: sub.topic,
				replayStream,
				stream,
				group,
				instanceId: member.instanceId,
				gaps,
				handler: deliver,
				authority: {
					sink: this.addresses.stream(member.parking),
					key: this.addresses.parkingState(member.parking),
					revision: this.registration.revision,
					limit: member.parkingRetry.maxPending,
				},
				inspectParkingCapacity: () =>
					connection.control.run(async (c) =>
						(
							await parkingSlots(c, {
								state: this.addresses.parkingState(member.parking),
								revision: this.registration.revision,
								limit: member.parkingRetry.maxPending,
							})
						).every((x) => x !== null),
					),
				disposition: (source, execution, observeCapacity) =>
					new RedisParkingDisposition(
						connection,
						this.publishWindow,
						this.registration,
						member,
						execution,
						source,
						this.options.settlement.timeoutMs,
						observeCapacity,
						leaseMs,
						(cause) => this.probe.healthCheckFailed(cause),
					),
				readClient,
				sockets,
				handle,
				recovery: this.readers,
				throughput: this.createThroughput(),
				brokerThroughput: this.throughput,
				options: this.options,
				connection,
				probe: this.probe,
				registry: this.consumers,
				registration,
				verifyMember: verify,
				timer: this.timer,
			});
			const stop = this.consumers.add(loop);
			return {
				lifetime: loop.lifetime.observation,
				activate: () => loop.activate(),
				stop,
			};
		} catch (error) {
			binding.close();
			await Promise.all([sockets.close(), handle.stop()]);
			if (error instanceof ConsumerBindingError) throw error;
			const reason = commandFailure(error);
			if (reason) throw new ConsumerBindingError(reason, error);

			throw error;
		} finally {
			signal.removeEventListener("abort", cancelDial);
		}
	}

	async proveParkingRecovery(
		member: ManifestSubscription,
		route: "live" | "replay",
		position: string,
		nonce: string,
	): Promise<void> {
		if (
			!/^[a-f0-9-]{36}$/.test(nonce) ||
			(route !== "live" && route !== "replay")
		)
			throw new RedisCommandRefused("Invalid parking challenge");
		const connection = this.requireConnection(),
			check = connection.pinWriters(),
			lane = connection.publisher;
		const group = this.registration.group(member),
			id = streamId(position),
			sink = this.addresses.stream(member.parking);
		const deadline =
			performance.now() + Math.min(5000, this.options.settlement.timeoutMs);
		const principal = await lane.execute(deadline, (writer) => {
			check();
			return writer.sendCommand<string>(["ACL", "WHOAMI"]);
		});
		const state = this.addresses.parkingState(member.parking),
			directory = {
				state,
				revision: this.registration.revision,
				limit: member.parkingRetry.maxPending,
			},
			op = `${route}:${id}`,
			source =
				route === "live"
					? this.addresses.stream(member.topic)
					: this.addresses.replay(member.parking);
		const slots = await lane.run((writer) => parkingSlots(writer, directory));
		const slot = slots.indexOf(op);
		if (slot < 0)
			throw new RedisCommandRefused("Missing parking challenge source");
		const slotKey = parkingRecordKey(state, slot);
		const exchange = (answer?: string) =>
			transaction(
				lane,
				deadline,
				[
					state,
					slotKey,
					parkingStripeKey(directory, op),
					source,
					this.addresses.routeKey(sink),
				],
				async (writer, commit) => {
					check();
					const [record, raw, clock, pending] = await Promise.all([
						getParkingRow(writer, directory, op, slot),
						writer.hGet(slotKey, "c"),
						writer.sendCommand(["TIME"]),
						writer.xPendingRange(source, group, id, id, 1),
					]);
					const proof = raw && JSON.parse(raw),
						t = redisNow(clock);
					if (
						!record ||
						!proof ||
						proof.token !== record.row.token ||
						record.row.principal !== principal ||
						proof.nonce !== nonce ||
						t < proof.issued ||
						t >= proof.untilMs ||
						!pending.length ||
						(await writer.get(this.addresses.routeKey(sink))) !==
							this.registration.revision
					)
						throw new RedisCommandRefused("Invalid parking challenge");
					if (answer === undefined) {
						return proof.ticket as string;
					}
					if (answer !== proof.ticket)
						throw new RedisCommandRefused("Invalid parking response");
					check();
					await commit([
						["HSET", slotKey, "c", JSON.stringify({ ...proof, proved: true })],
					]);
					return "proved";
				},
			);
		const answer = await exchange();
		// Redis reserves 0-0 and never appends it. Its specific rejection on
		// this authenticated path proves receipt of an actual full-sized XADD
		// while a missing route, denied ACL, OOM or lost reply stays unproved.
		const credit = this.publishWindow.transport(
			2 *
				(MAX_PARKING_FRAME_BYTES +
					Buffer.byteLength(sink) +
					Buffer.byteLength(op) +
					256),
		);
		await lane.execute(
			Math.min(deadline, credit.deadline),
			async (writer) => {
				check();
				const frame = await getBinary(writer, slotKey, "b");
				if (!frame) throw new RedisCommandRefused("Missing challenge frame");
				check();
				try {
					await writer.sendCommand([
						"XADD",
						sink,
						"NOMKSTREAM",
						"0-0",
						"payload",
						frame,
						"flume-park-source",
						op,
					]);
				} catch (cause) {
					if (
						cause instanceof ErrorReply &&
						/ID specified in XADD must be greater than 0-0/i.test(cause.message)
					)
						return;
					throw cause;
				}
				throw new RedisCommandRefused("Unconfirmed parking command path");
			},
			() => credit.release(),
		);
		if ((await exchange(answer)) !== "proved")
			throw new RedisCommandRefused("Unconfirmed worker parking path");
	}

	parkingTransport(): RedisParkingTransport {
		return new RedisParkingTransport(
			this.registration,
			() => this.requireConnection(),
			this.publishWindow,
		);
	}

	async sampleSaturation(): Promise<BrokerSaturation> {
		const control = this.requireConnection().control;
		const consumersByStream = new Map<string, ConsumerHandle[]>();
		for (const consumer of this.consumers) {
			const handles = consumersByStream.get(consumer.stream) ?? [];
			handles.push(consumer);
			consumersByStream.set(consumer.stream, handles);
		}

		const consumers: ConsumerSaturation[] = [];
		try {
			for (const [stream, handles] of consumersByStream) {
				const streamDepth = await control.run((writer) => writer.xLen(stream));
				const groups = await control.run((writer) =>
					writer.xInfoGroups(stream),
				);
				const byGroup = new Map(groups.map((g) => [String(g.name), g]));
				for (const consumer of handles) {
					const info = byGroup.get(consumer.group);
					consumers.push({
						stream,
						group: consumer.group,
						streamDepth,
						pendingCount: info ? Number(info.pending) : 0,
						consumerLag: info?.lag == null ? null : Number(info.lag),
						throughputPerSecond: consumer.throughputPerSecond(),
					});
				}
			}
		} catch (error) {
			throw asBrokerError(error);
		}

		return {
			admission: this.admission.snapshot(),
			throughputPerSecond: this.throughput.perSecond(),
			consumers,
			healthChecksSkipped: this.healthChecks.skipped,
		};
	}

	private async checkHeldGroups(): Promise<void> {
		const control = this.connection?.control;
		if (control === undefined) return;

		const consumers = [...this.consumers];
		const failures: unknown[] = [];
		for (const consumer of consumers) {
			try {
				await consumer.checkHeldGroup();
				await consumer.auditDelivery();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length)
			throw new AggregateError(failures, "Redis held-group checks failed");
	}

	private requireConnection(): RedisConnection {
		if (this.health.state.status === "terminal") throw new BrokerClosedError();

		if (
			!this.connection ||
			this.health.state.status === "starting" ||
			this.health.state.status === "stalled"
		)
			throw new BrokerNotConnectedError();

		if (this.connection.signal.aborted) throw new BrokerClosedError();

		return this.connection;
	}
}
