import { DeliveryMode } from "../domain/delivery-mode";
import { EventId } from "../domain/event-id";
import { ParkingAddress } from "../domain/parking-address";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { untilAborted } from "../mechanism/until-aborted";
import { BrokerClosedError } from "../ports/broker-closed-error";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { Bytes } from "../ports/codec";
import {
	Broker,
	ConsumerTerms,
	DeliveredMessage,
	MemoryUse,
	PreparedConsumer,
} from "../ports/consumer";
import { FlumeInstance } from "../ports/flume-instance";
import { ParkingStore } from "../ports/parking-store";
import {
	PublishRefusedError,
	PublishRefusedReason,
} from "../ports/publish-refused-error";
import {
	PublishRejectedError,
	PublishRejectedReason,
} from "../ports/publish-rejected-error";
import { RetentionSweep } from "../ports/retention-sweep";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { TopologyLostError } from "../ports/topology-lost-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { TopologyStore } from "../ports/topology-store";
import { EntryReadFailure } from "./entry-read-failure";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import {
	DeliverySession,
	FakeDeliveredMessage,
} from "./fake-delivered-message";
import { FakeGroup, GroupMember, ReadyDelivery } from "./fake-group";
import { FakeServer, instancePositionKey } from "./fake-server";
import { FakeTopologyStore } from "./fake-topology-store";
import { HeldPublish } from "./held-publish";
import { PublishedMessage } from "./published-message";

interface PrepareHold {
	readonly affected: (sub: Subscription) => boolean;
	readonly release: AbortController;
}

interface PrepareFailure {
	readonly affected: (sub: Subscription) => boolean;
	readonly cause: unknown;
}

interface JoinedMember {
	readonly key: string;
	readonly sub: Subscription;
	readonly group: FakeGroup;
	readonly member: GroupMember;
	readonly lifetime: ConsumerLifetime;
	lost?: TopologyLostError;
}

export class FakeBroker implements Broker {
	readonly heldPublishes: HeldPublish[] = [];
	private readonly heldCountWaiters: { count: number; reached: () => void }[] =
		[];
	private holding = false;
	private deduplicating = false;
	private publishFailure?: (eventId: EventId) => Error;
	readonly deliveries: FakeDeliveredMessage[] = [];
	private readonly joined: JoinedMember[] = [];
	private readonly idleWaiters: (() => void)[] = [];
	private callbacksRunning = 0;
	private deliveriesToLose = 0;
	private ackError: unknown;
	private parkError: unknown;
	private parkAcknowledgementError: unknown;
	private losesParkAcknowledgements = false;
	private parkRelease?: Promise<void>;
	private declareError: unknown;
	private closeError: unknown;
	private consumerStopError: unknown;
	private readEndRefusal: unknown;
	private isConnected = false;
	private isClosed = false;
	private connections = 0;
	private holdingConnects = false;
	private holdingCloses = false;
	private readonly closeHeld = Promise.withResolvers<void>();
	private closingConnection?: PromiseWithResolvers<void>;
	private connecting?: AbortController;
	private topologyHold?: AbortController;
	private prepareHold?: PrepareHold;
	private parkingHold?: AbortController;
	private consumerStopHold?: AbortController;
	private prepareFailure?: PrepareFailure;
	private entryReadFailure?: EntryReadFailure;
	private lengthReadFailure?: unknown;
	private sweepFailure?: unknown;
	private sweepRelease?: Promise<void>;
	private sweepsStarted = 0;
	/** The memory use the fake reports as last read; unset, it reports none. */
	memory?: MemoryUse;

	constructor(
		readonly instance: FlumeInstance,
		readonly server: FakeServer,
	) {}

	get connected(): boolean {
		return this.isConnected;
	}

	/** How many sweeps the broker has started. */
	get sweeps(): number {
		return this.sweepsStarted;
	}

	get dialling(): boolean {
		return this.connecting !== undefined;
	}

	async connect(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();

		if (this.holdingConnects) {
			const connecting = new AbortController();

			this.connecting = connecting;
			await untilAborted(
				new Promise<never>(() => {}),
				AbortSignal.any([signal, connecting.signal]),
			);
		}

		this.establish();
	}

	private establish(): void {
		this.isConnected = true;
		this.isClosed = false;
		this.connections += 1;
		this.endLost();
		for (const { group, member } of this.running()) group.reconnect(member);
	}

	private running(): JoinedMember[] {
		return this.joined.filter(({ member }) => !member.stopping);
	}

	get topology(): TopologyStore {
		return new FakeTopologyStore(this.server, this.instance.clock, {
			entryRead: async (address) => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				if (this.entryReadFailure?.covers(address))
					throw this.entryReadFailure.error;

				await this.topologyCall();
			},
			lengthRead: async () => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				if (this.lengthReadFailure !== undefined) throw this.lengthReadFailure;

				await this.topologyCall();
			},
			everyOtherCall: async () => {
				if (!this.isConnected)
					throw new FakeBrokerMisuseError(
						"declared-while-disconnected",
						this.instance.id,
					);

				await this.topologyCall();
			},
		});
	}

	get retention(): RetentionSweep {
		return {
			sweep: async ({ topic, cutoffMs, counted, parkings, expired }) => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				this.sweepsStarted += 1;
				await this.sweepRelease;
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				if (this.sweepFailure !== undefined) throw this.sweepFailure;

				for (const gap of this.server.sweep(topic, cutoffMs)) counted(gap);
				for (const { subscription, cutoffMs } of parkings) {
					const count = this.server.expireParked(subscription, cutoffMs);
					if (count > 0) expired({ subscription, count, bound: "exact" });
				}
			},
			gaps: async (topic) => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				return this.server.gaps(topic);
			},
			backlog: async (topic) => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				return this.server.backlog(topic);
			},
			lost: async (subscription, resource) => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				this.server.lost(subscription, resource);
			},
			observePositions: async (topic) => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				return {
					connection: `${this.instance.id}:${this.connections}`,
					positions: this.server.instancePositions(
						topic,
						this.instance.clock.monotonicNow(),
					),
				};
			},
			deleteInstancePosition: async (position) => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				this.server.deleteInstancePosition(position);
			},
		};
	}

	get parking(): ParkingStore {
		return {
			list: async (subscription, page) => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				if (this.parkingHold)
					await untilAborted(
						new Promise<never>(() => {}),
						this.parkingHold.signal,
					);

				return this.server.parkedEntries(subscription, page);
			},
			redrive: async (subscription, page, rules) => {
				if (!this.isConnected)
					throw new TopologyReadRefusedError("disconnected");

				if (this.parkingHold)
					await untilAborted(
						new Promise<never>(() => {}),
						this.parkingHold.signal,
					);

				return this.server.redrive(
					subscription,
					page,
					rules,
					this.server.nowMs(this.instance.clock),
				);
			},
		};
	}

	private async topologyCall(): Promise<void> {
		if (this.declareError !== undefined) throw this.declareError;

		if (this.topologyHold)
			await untilAborted(
				new Promise<never>(() => {}),
				this.topologyHold.signal,
			);
	}

	async close(signal: AbortSignal): Promise<void> {
		if (this.running().length > 0)
			throw new FakeBrokerMisuseError(
				"closed-with-running-consumers",
				this.instance.id,
			);

		if (this.closeError !== undefined) throw this.closeError;

		if (this.holdingCloses && this.isConnected)
			this.closingConnection = Promise.withResolvers<void>();
		this.connecting?.abort(new BrokerClosedError());
		this.connecting = undefined;
		this.topologyHold?.abort(new BrokerClosedError());
		this.prepareHold?.release.abort(new BrokerClosedError());
		this.parkingHold?.abort(new BrokerClosedError());
		this.consumerStopHold?.abort(new BrokerClosedError());
		this.isConnected = false;
		this.isClosed = true;
		const closing = this.closingConnection;
		if (!closing) return;

		this.closeHeld.resolve();
		try {
			await untilAborted(closing.promise, signal);
		} catch (cause) {
			closing.resolve();
			this.closingConnection = undefined;
			throw new CloseIncompleteError({
				outstanding: ["fake connection"],
				cause,
			});
		}
	}

	get published(): readonly PublishedMessage[] {
		return this.server.published;
	}

	dropConnection(): void {
		this.isConnected = false;
		for (const { group, member } of this.running()) group.disconnect(member);
	}

	restoreConnection(): void {
		this.establish();
	}

	holdConnects(): void {
		this.holdingConnects = true;
	}

	/** Holds every topology call until the broker closes. */
	holdTopology(): void {
		this.topologyHold = new AbortController();
	}

	/** Holds each consumer preparation from now on that `affected` selects until its signal aborts or the broker closes. */
	holdPrepares(affected: (sub: Subscription) => boolean): void {
		this.prepareHold = { affected, release: new AbortController() };
	}

	/** Holds every parking listing and redrive until the broker closes. */
	holdParking(): void {
		this.parkingHold = new AbortController();
	}

	/** Holds every consumer stop until the broker closes, as a stop waiting on a server that never answers does. */
	holdConsumerStops(): void {
		this.consumerStopHold = new AbortController();
	}

	holdCloses(): void {
		this.holdingCloses = true;
	}

	/** Resolves once a close is held open, waiting on its signal. */
	untilCloseHeld(): Promise<void> {
		return this.closeHeld.promise;
	}

	failDeclaresWith(error: unknown): void {
		this.declareError = error;
	}

	/**
	 * Fails each read of the topic's entry, or of the subscription's entry when
	 * one is named.
	 */
	failEntryReadsWith(
		error: unknown,
		entry: { readonly topic: string; readonly subscription?: string },
	): void {
		this.entryReadFailure = new EntryReadFailure(error, entry);
	}

	/** Lets entry reads that `failEntryReadsWith` failed succeed again. */
	restoreEntryReads(): void {
		this.entryReadFailure = undefined;
	}

	/** Fails each read of a topic's length with `error`, until called with `undefined`. */
	failLengthReadsWith(error: unknown): void {
		this.lengthReadFailure = error;
	}

	failSweepsWith(error: unknown): void {
		this.sweepFailure = error;
	}

	failClosesWith(error: unknown): void {
		this.closeError = error;
	}

	/** Fails each consumer preparation from now on that `affected` selects with `cause`. */
	failPrepares(affected: (sub: Subscription) => boolean, cause: unknown): void {
		this.prepareFailure = { affected, cause };
	}

	failConsumerStopsWith(error: unknown): void {
		this.consumerStopError = error;
	}

	/** Each consumer stop from now on reports `cause` as a read whose end the broker refused. */
	refuseReadEndsWith(cause: unknown): void {
		this.readEndRefusal = cause;
	}

	/** Stores an event published again with one id inside its topic's deduplication window once, as an adapter with publish deduplication on does. */
	deduplicatePublishes(): void {
		this.deduplicating = true;
	}

	/** Counts the next delivery to this broker's consumers without handing it over, as a reply lost in transit would, so it returns only once its lease ends. */
	loseNextDelivery(): void {
		this.deliveriesToLose += 1;
	}

	failAcksWith(error: unknown): void {
		this.ackError = error;
	}

	failParksWith(error: unknown): void {
		this.parkError = error;
	}

	/** Each park from now on stores its dead letter and then fails with `error`, leaving the delivery pending. */
	failParkAcknowledgementsWith(error: unknown): void {
		this.parkAcknowledgementError = error;
	}

	/** Each park from now on stores its dead letter and then acknowledges its delivery over and over, unconfirmed, until the park's signal aborts. */
	loseParkAcknowledgements(): void {
		this.losesParkAcknowledgements = true;
	}

	/** Holds each sweep from now on until the returned function runs. */
	holdSweeps(): () => void {
		const released = Promise.withResolvers<void>();

		this.sweepRelease = released.promise;

		return () => released.resolve();
	}

	/** Holds each park from now on until the returned release is called, the way a slow parking write keeps its delivery waiting. */
	holdParks(): () => void {
		const released = Promise.withResolvers<void>();

		this.parkRelease = released.promise;

		return () => released.resolve();
	}

	refusePublishes(cause: PublishRefusedReason): void {
		this.publishFailure = (eventId) => new PublishRefusedError(cause, eventId);
	}

	rejectPublishes(cause: PublishRejectedReason): void {
		this.publishFailure = (eventId) => new PublishRejectedError(cause, eventId);
	}

	holdPublishes(): void {
		this.holding = true;
	}

	publishesHeld(count: number): Promise<void> {
		const reached = Promise.withResolvers<void>();

		this.heldCountWaiters.push({ count, reached: reached.resolve });
		this.wakeHeldCountWaiters();

		return reached.promise;
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		if (!this.isConnected)
			throw new PublishRefusedError("disconnected", eventId);

		if (this.publishFailure) throw this.publishFailure(eventId);

		if (this.server.isLost(topic))
			throw new PublishRejectedError("lost", eventId);

		if (this.holding) await this.hold(new HeldPublish(topic, body));
		if (this.server.isFull(topic, body))
			throw new PublishRefusedError("full", eventId);

		const nowMs = this.server.nowMs(this.instance.clock);

		if (!this.deduplicating) {
			this.server.append(topic, body, nowMs);
			return;
		}

		if (this.server.storedWithinWindow(topic, eventId, nowMs)) return;

		this.server.append(topic, body, nowMs);
		this.server.markStored(topic, eventId, nowMs);
	}

	private hold(held: HeldPublish): Promise<void> {
		this.heldPublishes.push(held);
		this.wakeHeldCountWaiters();

		return held.settled;
	}

	private wakeHeldCountWaiters(): void {
		for (const waiter of [...this.heldCountWaiters]) {
			if (this.heldPublishes.length < waiter.count) continue;

			this.heldCountWaiters.splice(this.heldCountWaiters.indexOf(waiter), 1);
			waiter.reached();
		}
	}

	async prepare(
		sub: Subscription,
		_terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		if (this.prepareHold?.affected(sub)) {
			const sources = [this.prepareHold.release.signal];

			if (signal) sources.push(signal);
			await untilAborted(
				new Promise<never>(() => {}),
				AbortSignal.any(sources),
			);
		}
		if (this.prepareFailure?.affected(sub)) throw this.prepareFailure.cause;

		const { clock } = this.instance;
		const key = this.groupKey(sub);
		const group = this.server.group(key, sub);
		const lifetime = new ConsumerLifetime("starting");
		let member: GroupMember | undefined;
		const inFlight = new Set<Promise<void>>();

		return {
			lifetime,
			activate: async () => {
				if (lifetime.state.status !== "starting")
					throw new Error("consumer cannot activate");

				member = group.join({
					deliver: (msg, finished) => {
						const delivery = this.track(deliver, msg, finished);

						inFlight.add(delivery);
						void delivery
							.catch(() => {})
							.finally(() => inFlight.delete(delivery));

						return delivery;
					},
					message: (delivery, session) => {
						const msg = this.message(sub, delivery, session);

						this.deliveries.push(msg);

						return msg;
					},
					clock,
					slots: sub.slots,
					connected: this.isConnected,
				});
				this.joined.push({ key, sub, group, member, lifetime });
				lifetime.run();
			},
			stop: async () => {
				if (member) group.quiesce(member);
				await Promise.allSettled(inFlight);
				if (this.readEndRefusal !== undefined)
					lifetime.readFailed(this.readEndRefusal);

				try {
					await this.consumerStopAnswered();
					if (this.isClosed) throw new BrokerClosedError();

					if (sub.delivery === DeliveryMode.Broadcast) this.deletePosition(key);
				} finally {
					if (member) group.leave(member);
					lifetime.stop();
				}
				if (this.consumerStopError !== undefined) throw this.consumerStopError;
			},
		};
	}

	private deletePosition(key: string): void {
		if (!this.isConnected)
			throw new Error("the connection is down, so the position remains");

		this.server.destroyGroup(key);
	}

	private async consumerStopAnswered(): Promise<void> {
		if (this.consumerStopHold)
			await untilAborted(
				new Promise<never>(() => {}),
				this.consumerStopHold.signal,
			);
	}

	/** Ends each consumer `affected` selects as lost, which one on a dropped connection learns only once it is restored. */
	lose(
		affected: (sub: Subscription) => boolean,
		cause: TopologyLostError = new TopologyLostError(),
	): void {
		for (const joined of this.joined)
			if (affected(joined.sub)) joined.lost = cause;

		if (this.isConnected) this.endLost();
	}

	private endLost(): void {
		for (const { group, member, lifetime, lost } of this.joined) {
			if (lost === undefined) continue;

			group.leave(member);
			lifetime.fail("lost", lost);
		}
	}

	/** Reports `cause` as a read that failed for each running consumer `affected` selects. */
	failReads(affected: (sub: Subscription) => boolean, cause: unknown): void {
		for (const { sub, member, lifetime } of this.joined) {
			if (member.stopped || !affected(sub)) continue;

			lifetime.readFailed(cause);
		}
	}

	private groupKey(sub: Subscription): string {
		if (sub.delivery !== DeliveryMode.Broadcast) return sub.key();

		return instancePositionKey({
			subscription: sub,
			instanceId: this.instance.id,
		});
	}

	private latestMember(sub: Subscription): GroupMember | undefined {
		const key = this.groupKey(sub);
		return this.joined.findLast(
			(joined) => joined.key === key && !joined.member.stopping,
		)?.member;
	}

	idle(): Promise<void> {
		const idle = Promise.withResolvers<void>();

		this.idleWaiters.push(idle.resolve);
		this.wakeIdleWaiters();

		return idle.promise;
	}

	private async track(
		deliver: (msg: DeliveredMessage) => Promise<void>,
		msg: DeliveredMessage,
		finished: () => void,
	): Promise<void> {
		if (this.deliveriesToLose > 0) {
			this.deliveriesToLose -= 1;
			finished();

			return;
		}

		this.callbacksRunning += 1;
		try {
			await deliver(msg);
		} finally {
			finished();
			this.callbacksRunning -= 1;
			this.wakeIdleWaiters();
		}
	}

	private wakeIdleWaiters(): void {
		if (this.callbacksRunning > 0) return;

		for (const wake of this.idleWaiters.splice(0)) wake();
	}

	isConsuming(sub: Subscription): boolean {
		return this.latestMember(sub) !== undefined;
	}

	publishedTo(
		destination: Topic | ParkingAddress | string,
	): PublishedMessage[] {
		return this.server.publishedTo(destination);
	}

	async deliverFresh(
		sub: Subscription,
		message: { id: string; body: Bytes; topic?: Topic; storedAtMs?: number },
	): Promise<FakeDeliveredMessage> {
		return this.deliver(sub, { ...message, deliveryCount: 1 });
	}

	async redeliver(
		sub: Subscription,
		message: {
			id: string;
			body: Bytes;
			count: number;
			topic?: Topic;
			storedAtMs?: number;
		},
	): Promise<FakeDeliveredMessage> {
		if (message.count <= 1)
			throw new FakeBrokerMisuseError("fresh-redelivery-count", sub.key());

		return this.deliver(sub, {
			id: message.id,
			body: message.body,
			topic: message.topic,
			deliveryCount: message.count,
			storedAtMs: message.storedAtMs,
		});
	}

	private async deliver(
		sub: Subscription,
		message: {
			id: string;
			body: Bytes;
			deliveryCount: number;
			topic?: Topic;
			storedAtMs?: number;
		},
	): Promise<FakeDeliveredMessage> {
		const key = this.groupKey(sub);
		if (!this.joined.some((joined) => joined.key === key))
			throw new FakeBrokerMisuseError("unregistered-consumer", sub.key());

		const member = this.latestMember(sub);
		if (!member) throw new FakeBrokerMisuseError("stopped-consumer", sub.key());

		if (!member.connected)
			throw new FakeBrokerMisuseError(
				"delivered-while-disconnected",
				sub.key(),
			);

		const delivered = this.message(
			sub,
			{
				entry: {
					id: message.id,
					body: message.body,
					storedAtMs:
						message.storedAtMs ?? this.server.nowMs(this.instance.clock),
					route: "topic",
				},
				deliveryCount: message.deliveryCount,
			},
			{
				isCurrent: () => !member.stopped,
				settle: () => {},
				handBack: () => {},
				extend: () => {},
			},
			message.topic,
		);

		await member.deliver(delivered, () => {});

		return delivered;
	}

	private message(
		sub: Subscription,
		delivery: ReadyDelivery,
		session: DeliverySession,
		topic = sub.topic,
	): FakeDeliveredMessage {
		const instanceId =
			sub.delivery === DeliveryMode.Broadcast ? this.instance.id : undefined;
		const delivered = new FakeDeliveredMessage({
			topic,
			id: delivery.entry.id,
			body: delivery.entry.body,
			deliveryCount: delivery.deliveryCount,
			storedAtMs: delivery.entry.storedAtMs,
			route: delivery.entry.route,
			instanceId,
			binding: {
				isCurrent: () => {
					this.requireConnected();
					return session.isCurrent();
				},
				settle: (outcome) => {
					this.requireConnected();
					session.settle(outcome);
				},
				handBack: (delayMs) => session.handBack(delayMs),
				extend: () => {
					this.requireConnected();
					session.extend();
				},
				publish: async (destination, frame) => {
					this.requireConnected();
					if (!destination.equals(sub.parkingAddress()))
						throw new FakeBrokerMisuseError(
							"foreign-parking-destination",
							sub.key(),
						);

					try {
						this.server.park(destination, frame, {
							delivery: `${delivery.entry.route}:${delivery.entry.id}`,
							parkedAtMs: this.server.nowMs(this.instance.clock),
						});
					} catch (cause) {
						if (cause instanceof TopologyLostError)
							this.lose((lost) => lost.key() === sub.key(), cause);
						throw cause;
					}
				},
			},
		});

		if (this.ackError !== undefined) delivered.failAckWith(this.ackError);
		if (this.parkError !== undefined) delivered.failParkWith(this.parkError);
		if (this.parkRelease !== undefined)
			delivered.holdParksUntil(this.parkRelease);
		if (this.parkAcknowledgementError !== undefined)
			delivered.failParkAcknowledgementWith(this.parkAcknowledgementError);
		if (this.losesParkAcknowledgements) delivered.loseParkAcknowledgements();

		return delivered;
	}

	private requireConnected(): void {
		if (!this.isConnected) throw new SettlementUnconfirmedError();
	}
}
