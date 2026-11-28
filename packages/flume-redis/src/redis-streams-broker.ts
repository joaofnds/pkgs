import {
	activateConsumer,
	Broker,
	Bytes,
	ConsumerBindingError,
	ConsumerFailureReason,
	ConsumerLifetime,
	ConsumerObservation,
	DeadLetter,
	DeliveredMessage,
	DeliveryMode,
	InvalidFlumeConfigurationError,
	PreparedConsumer,
	PublishOutcomeError,
	PublishReservation,
	PublishWindow,
	RunningConsumer,
	StartFrom,
	Subscription,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import { Throughput } from "@joaofnds/throughput";
import { ErrorReply, RESP_TYPES } from "redis";
import { BrokerAlreadyConnectedError } from "./broker-already-connected-error";
import { BrokerClosedError } from "./broker-closed-error";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { BrokerProbe } from "./broker-probe";
import { BrokerSaturation } from "./broker-saturation";
import { ClientLifecycle } from "./client-lifecycle";
import {
	createReadClient,
	ReadClient,
	watchTermination,
	whileOpening,
} from "./clients";
import { ConsumerLoop } from "./consumer-loop";
import { ConsumerHandle, ConsumerRegistry } from "./consumer-registry";
import { ConsumerSaturation } from "./consumer-saturation";
import { asBrokerError, commandFailure } from "./errors";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { MaintenanceSweep } from "./maintenance-sweep";
import { NoopBrokerProbe } from "./noop-broker-probe";
import {
	RedisStreamsBrokerOptions,
	ResolvedOptions,
	resolveOptions,
} from "./options";
import { RedisAddresses } from "./redis-addresses";
import { RedisCommandLane } from "./redis-command-lane";
import { RedisCommandRefused } from "./redis-command-refused";
import { RedisConnection } from "./redis-connection";
import { withRedisDeadline } from "./redis-deadline";
import { RedisHandles } from "./redis-handles";
import { RedisReaderRecovery } from "./redis-reader-recovery";
import { RedriveResult } from "./redrive-result";
import { minStreamId } from "./stream-id";
import { bodyOf, PAYLOAD_FIELD } from "./stream-message";

const REGISTRY_SCAN_COUNT = 100;

export class RedisStreamsBroker implements Broker {
	readonly publishWindow: PublishWindow;
	private readonly options: ResolvedOptions;
	private readonly readers: RedisReaderRecovery;
	private readonly persistentBroadcastIdentity: boolean;
	private readonly transientSpecs = new Map<string, string>();
	private readonly addresses: RedisAddresses;
	private readonly createThroughput: () => Throughput;
	private readonly throughput: Throughput;
	private readonly probe: BrokerProbe<unknown>;
	private connection?: RedisConnection;
	private health = new ConsumerLifetime("starting");
	private closing?: Promise<void>;
	private lifecycle?: ClientLifecycle;
	private readonly heartbeatSweep: MaintenanceSweep;
	private readonly reapSweep: MaintenanceSweep;
	private readonly consumers = new ConsumerRegistry<ConsumerLoop>();
	private readonly registryCursors = new Map<string, string>();

	constructor(
		options: RedisStreamsBrokerOptions,
		probe: BrokerProbe = new NoopBrokerProbe(),
		throughput: () => Throughput = () => new Throughput(60, 1000),
	) {
		this.options = resolveOptions(options);
		this.publishWindow = new PublishWindow(this.options.transport);
		this.readers = new RedisReaderRecovery(
			this.options.redis,
			options.managedReplacement,
		);
		this.persistentBroadcastIdentity = options.instanceId !== undefined;
		this.addresses = new RedisAddresses(this.options.generation);
		this.createThroughput = throughput;
		this.throughput = throughput();
		this.probe = new GuardedBrokerProbe(probe);

		this.heartbeatSweep = new MaintenanceSweep(
			() => this.heartbeat(),
			(error) => this.probe.heartbeatFailed(error),
			this.options.broadcast.heartbeatInterval,
		);
		this.reapSweep = new MaintenanceSweep(
			() => this.reap(),
			(error) => this.probe.reapFailed(error),
			this.options.reaper.interval,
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
		const handles = new RedisHandles();
		let control: RedisCommandLane;
		let publisher: RedisCommandLane;
		try {
			control = new RedisCommandLane(
				this.options.redis,
				this.options.settlement.maxCount,
				this.options.settlement.timeoutMs,
				handles.reserve(),
			);
			const options = this.options.redis;
			publisher = new RedisCommandLane(
				{ ...options, name: options.name && `publish:${options.name}` },
				this.publishWindow.limits.maxCount,
				this.publishWindow.limits.timeoutMs,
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
		const ready = () => {
			if (
				connection.signal.aborted ||
				!control.client.isReady ||
				!publisher.client.isReady
			)
				return;

			connection.lifetime.resume();
			for (const loop of this.consumers) loop.refreshHealth();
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
			"Redis connect deadline elapsed",
			this.publishWindow.limits.timeoutMs,
			[],
			async (deadline) => {
				try {
					await connection.track(async (shutdown) => {
						const signal = AbortSignal.any([shutdown, deadline]);
						await Promise.all([control.open(signal), publisher.open(signal)]);
						signal.throwIfAborted();
						this.throughput.start();
						this.heartbeatSweep.start();
						this.reapSweep.start();
					});
				} catch (error) {
					if (this.connection !== connection) throw error;

					if (!this.closing) {
						connection.lifetime.fail("failed", error, "connection");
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
		const timeout = setTimeout(
			() => barrier.reject(new Error("Redis shutdown deadline elapsed")),
			this.options.settlement.timeoutMs,
		);
		connection.lifetime.drain();
		this.lifecycle?.stop();
		connection.revoke();
		void this.closeConnection(connection)
			.finally(() => {
				this.connection = undefined;
				clearTimeout(timeout);
			})
			.then(barrier.resolve, barrier.reject);
		return barrier.promise;
	}

	private async closeConnection(connection: RedisConnection): Promise<void> {
		const operations = [
			connection.publisher.close(),
			this.heartbeatSweep.stop(),
			this.reapSweep.stop(),
			this.consumers.stopAll(),
			connection.settled(),
			Promise.resolve().then(() => this.throughput.stop()),
		];
		const deadline = setTimeout(() => {
			void connection.control.close();
		}, this.options.settlement.timeoutMs);
		try {
			const results = await Promise.allSettled(operations);
			const failures = results.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			);
			if (failures.length)
				throw new AggregateError(failures, "Redis shutdown failed");
		} finally {
			clearTimeout(deadline);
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
			stream = this.addresses.stream(topic);
			connection = this.requireConnection();
		} catch (cause) {
			throw new PublishOutcomeError("refused", cause);
		}
		// The SDK writes the payload Buffer and RESP framing, and the native
		// stream can retain a second wire copy while the write drains.
		const wireBytes = body.byteLength + Buffer.byteLength(stream) + 128;
		const transport = this.publishWindow.transport(2 * wireBytes, staged);
		try {
			const id = await connection.publisher.execute(
				transport.deadline,
				(writer) => {
					const payload = Buffer.allocUnsafeSlow(body.byteLength);
					payload.set(body);
					return writer.xAddNoMkStream(stream, "*", {
						[PAYLOAD_FIELD]: payload,
					});
				},
				transport.release,
			);
			if (id === null)
				throw new PublishOutcomeError(
					"rejected",
					new Error("Redis destination stream is missing"),
				);
		} catch (cause) {
			if (cause instanceof PublishOutcomeError) throw cause;

			if (cause instanceof RedisCommandRefused)
				throw new PublishOutcomeError("refused", cause);

			throw new PublishOutcomeError(
				cause instanceof ErrorReply ? "rejected" : "unknown",
				cause,
			);
		}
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
	): Promise<PreparedConsumer> {
		const connection = this.requireConnection();
		return withRedisDeadline(
			"Redis bind deadline elapsed",
			this.options.settlement.timeoutMs,
			signal ? [connection.signal, signal] : [connection.signal],
			(stop) =>
				connection.track(() => this.bind(connection, sub, deliver, stop)),
		);
	}

	private async bind(
		connection: RedisConnection,
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const stream = this.addresses.stream(sub.topic);
		const broadcast = sub.delivery === DeliveryMode.Broadcast;
		const group = this.addresses.group(sub, this.options.instanceId);
		const control = connection.control;
		const handle = connection.handles.reserve();
		const sockets = handle.sockets();
		const cancelDial = () => sockets.current()?.socket.destroy(signal.reason);
		signal.addEventListener("abort", cancelDial, { once: true });
		try {
			const readClient = createReadClient(sockets.options(this.options.redis));
			sockets.watch(readClient);
			await sockets.run(() =>
				whileOpening(
					readClient,
					signal,
					async () => {
						await this.claimSubscriptionSpec(readClient, group, sub);
						await this.ensureGroup(readClient, stream, group, sub.startFrom);
						if (broadcast)
							await this.registerBroadcastGroup(readClient, stream, group);
					},
					() => sockets.revoke(),
				),
			);
			signal.throwIfAborted();
			const loop = new ConsumerLoop({
				topic: sub.topic,
				stream,
				group,
				broadcast,
				handler: deliver,
				readClient,
				sockets,
				handle,
				recovery: this.readers,
				throughput: this.createThroughput(),
				brokerThroughput: this.throughput,
				options: this.options,
				control,
				probe: this.probe,
				registry: this.consumers,
				releaseGroup: () => this.destroyBroadcastGroup(control, stream, group),
			});
			const stop = this.consumers.add(loop);
			return {
				lifetime: loop.lifetime.observation,
				activate: () => loop.activate(),
				stop,
			};
		} catch (error) {
			await Promise.all([sockets.close(), handle.stop()]);
			const reason = commandFailure(error);
			if (reason) throw new ConsumerBindingError(reason, error);

			throw error;
		} finally {
			signal.removeEventListener("abort", cancelDial);
		}
	}

	private async claimSubscriptionSpec(
		client: ReadClient,
		group: string,
		sub: Subscription,
	): Promise<void> {
		const revision = JSON.stringify([
			sub.startFrom,
			sub.retry.maxAttempts,
			this.options.reclaim.minIdleTime,
		]);
		const existing =
			sub.delivery === DeliveryMode.Broadcast &&
			!this.persistentBroadcastIdentity
				? this.registerTransientSpec(group, revision)
				: await this.registerDurableSpec(client, group, revision);
		if (existing !== revision) {
			throw new InvalidFlumeConfigurationError(
				"redis.subscription",
				"compatible with the registered start, retry, and reclaim settings",
			);
		}
	}

	private registerTransientSpec(group: string, revision: string): string {
		const existing = this.transientSpecs.get(group);
		if (existing !== undefined) return existing;
		this.transientSpecs.set(group, revision);
		return revision;
	}

	private async registerDurableSpec(
		client: ReadClient,
		group: string,
		revision: string,
	): Promise<string | null> {
		const key = this.addresses.specificationKey(group);
		const claimed = await client.set(key, revision, { condition: "NX" });
		if (claimed !== null) return revision;

		const existing = await client.get(key);
		return existing?.toString() ?? null;
	}

	async redriveDeadLetters(parking: Topic): Promise<RedriveResult> {
		if (parking.parking === undefined) {
			throw new InvalidFlumeConfigurationError("parking", "a parking topic");
		}
		const deadStream = this.addresses.stream(parking);
		const redrivenKey = this.addresses.redriveKey(parking);
		const live = new Topic(parking.name);
		const control = this.requireConnection().control;

		let redriven = 0;
		let skipped = 0;
		try {
			const entries = await control.run((writer) =>
				writer
					.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
					.xRange(deadStream, "-", "+"),
			);
			for (const entry of entries ?? []) {
				const deadLetter = DeadLetter.parse(bodyOf(entry.message));
				const id = deadLetter.originalId;
				if (id === undefined) {
					skipped += 1;
					continue;
				}
				const seen = await control.run((writer) =>
					writer.sIsMember(redrivenKey, id),
				);
				if (seen) {
					skipped += 1;
					continue;
				}
				await this.publish(live, deadLetter.body);
				await control.run((writer) => writer.sAdd(redrivenKey, id));
				redriven += 1;
			}
		} catch (error) {
			throw asBrokerError(error);
		}

		const result: RedriveResult = { redriven, skipped };
		this.probe.redrove(result);
		return result;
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
						consumerLag: info ? Number(info.lag ?? 0) : 0,
						throughputPerSecond: consumer.throughputPerSecond(),
					});
				}
			}
		} catch (error) {
			throw asBrokerError(error);
		}

		return {
			throughputPerSecond: this.throughput.perSecond(),
			consumers,
			reapSweepsSkipped: this.reapSweep.skipped,
			heartbeatSweepsSkipped: this.heartbeatSweep.skipped,
		};
	}

	private async ensureGroup(
		client: ReadClient,
		stream: string,
		group: string,
		startFrom: StartFrom,
	): Promise<void> {
		const start = startFrom === "beginning" ? "0" : "$";
		try {
			await client.xGroupCreate(stream, group, start, {
				MKSTREAM: true,
			});
		} catch (error) {
			if (error instanceof Error && error.message.includes("BUSYGROUP")) {
				return;
			}
			throw error;
		}
	}

	private async heartbeat(): Promise<void> {
		const control = this.connection?.control;
		if (control === undefined) return;

		const consumers = [...this.consumers];
		const failures: unknown[] = [];
		for (const consumer of consumers) {
			try {
				if (consumer.broadcast)
					await control.run((writer) =>
						writer.set(this.addresses.heartbeatKey(consumer.group), "1", {
							expiration: {
								type: "PX",
								value: this.options.broadcast.heartbeatTtl,
							},
						}),
					);
				await consumer.checkHeldGroup();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length)
			throw new AggregateError(failures, "Redis heartbeat checks failed");
	}

	private async registerBroadcastGroup(
		writeClient: ReadClient,
		stream: string,
		group: string,
	): Promise<void> {
		// Heartbeat key written BEFORE registry SADD: a reaper racing between the two writes
		// would destroy a brand-new group if the key were absent when it checks the registry.
		await writeClient.set(this.addresses.heartbeatKey(group), "1", {
			expiration: { type: "PX", value: this.options.broadcast.heartbeatTtl },
		});
		await writeClient.sAdd(this.addresses.registryKey(stream), group);
	}

	private async reap(): Promise<void> {
		const control = this.connection?.control;
		if (control === undefined) return;

		const streams = new Set<string>();
		for (const consumer of this.consumers) streams.add(consumer.stream);
		let groupsDestroyed = 0;
		let streamsTrimmed = 0;
		for (const stream of streams) {
			const members = await this.readRegistryPage(control, stream);
			const dead = await this.destroyExpiredBroadcastGroups(
				control,
				stream,
				members,
			);
			groupsDestroyed += dead.size;
			if (this.options.reaper.trim) {
				const trimmed = await this.trimStream(control, stream, dead);
				if (trimmed) streamsTrimmed += 1;
			}
		}
		this.pruneRegistryCursors(streams);

		if (groupsDestroyed > 0 || streamsTrimmed > 0) {
			this.probe.reaped({ groupsDestroyed, streamsTrimmed });
		}
	}

	private async readRegistryPage(
		control: RedisCommandLane,
		stream: string,
	): Promise<string[]> {
		const cursor = this.registryCursors.get(stream) ?? "0";
		const page = await control.run((writer) =>
			writer.sScan(this.addresses.registryKey(stream), cursor, {
				COUNT: REGISTRY_SCAN_COUNT,
			}),
		);

		if (page.cursor === "0") this.registryCursors.delete(stream);
		else this.registryCursors.set(stream, page.cursor);

		return page.members;
	}

	private pruneRegistryCursors(streams: ReadonlySet<string>): void {
		for (const stream of this.registryCursors.keys()) {
			if (!streams.has(stream)) this.registryCursors.delete(stream);
		}
	}

	private async destroyExpiredBroadcastGroups(
		control: RedisCommandLane,
		stream: string,
		members: readonly string[],
	): Promise<Set<string>> {
		const dead = new Set<string>();
		for (const group of members) {
			const alive = await control.run((writer) =>
				writer.exists(this.addresses.heartbeatKey(group)),
			);
			if (alive > 0) continue;
			await control.run((writer) => writer.xGroupDestroy(stream, group));
			await control.run((writer) =>
				writer.sRem(this.addresses.registryKey(stream), group),
			);
			dead.add(group);
		}
		return dead;
	}

	private async trimStream(
		control: RedisCommandLane,
		stream: string,
		dead: Set<string>,
	): Promise<boolean> {
		const groups = await control.run((writer) => writer.xInfoGroups(stream));
		const live = groups.filter((group) => !dead.has(String(group.name)));
		if (live.length === 0) return false;

		const floors: string[] = [];
		for (const group of live) {
			floors.push(
				await this.groupLowWaterMark(
					control,
					stream,
					String(group.name),
					String(group["last-delivered-id"]),
				),
			);
		}
		await control.run((writer) =>
			writer.xTrim(stream, "MINID", minStreamId(floors)),
		);
		return true;
	}

	private async groupLowWaterMark(
		control: RedisCommandLane,
		stream: string,
		group: string,
		lastDeliveredId: string,
	): Promise<string> {
		const pending = await control.run((writer) =>
			writer.xPending(stream, group),
		);
		if (pending.pending > 0 && pending.firstId !== null) {
			return String(pending.firstId);
		}
		return lastDeliveredId;
	}

	private async destroyBroadcastGroup(
		control: RedisCommandLane,
		stream: string,
		group: string,
	): Promise<void> {
		await control.run((writer) => writer.xGroupDestroy(stream, group));
		await control.run((writer) =>
			writer.sRem(this.addresses.registryKey(stream), group),
		);
		await control.run((writer) =>
			writer.del(this.addresses.heartbeatKey(group)),
		);
	}

	private requireConnection(): RedisConnection {
		if (this.health.state.status === "terminal") throw new BrokerClosedError();

		if (!this.connection || this.health.state.status === "starting")
			throw new BrokerNotConnectedError();

		if (this.connection.signal.aborted) throw new BrokerClosedError();

		return this.connection;
	}
}
