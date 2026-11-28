import {
	ConsumerFailureReason,
	ConsumerLifetime,
	ConsumerObservation,
	DeliveredMessage,
	PreparedConsumer,
} from "@joaofnds/flume";
import { ConsumerNotification, JsMsg } from "@nats-io/jetstream";
import { PermissionViolationError } from "@nats-io/nats-core";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { ConnectionEvents } from "./connection-lifecycle";
import { ConsumerDrain } from "./consumer-drain";
import { ConsumerEndedError } from "./consumer-ended-error";
import { ConsumerHealth } from "./consumer-health";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { ConsumerAddress } from "./nats-address";
import { SettlementFor } from "./nats-delivered-message";
import { natsFailureReason } from "./nats-failure-reason";

export interface NatsMessageSource extends AsyncIterable<JsMsg> {
	stop(): void;
	status(): AsyncIterable<ConsumerNotification>;
}

interface Binding {
	readonly address: ConsumerAddress;
	readonly recheck: (force?: boolean) => void | Promise<void>;
	readonly verified: () => boolean;
	readonly open: () => Promise<NatsMessageSource>;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly connection: ConnectionEvents;
	readonly revoked: AbortSignal;
	readonly settlementFor: SettlementFor;
	readonly connectionClosed: () => boolean;
	readonly release: () => void;
}

export class NatsConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	private readonly ending = new AbortController();
	private opening?: Promise<void>;
	private messages?: NatsMessageSource;
	private closing?: Promise<void>;
	private closed?: Promise<void>;
	private readonly unsubscribe: () => void;

	constructor(
		private readonly binding: Binding,
		private readonly probe: GuardedBrokerProbe,
		private readonly options: {
			readonly concurrency: number;
			readonly idleHeartbeat: number;
		},
	) {
		this.unsubscribe = binding.connection.subscribe({
			disconnected: () => this.owner.stall(),
			reconnected: () => {
				void this.verify();
			},
			refused: (error) => this.refused(error),
		});
	}

	private async verify(force = false): Promise<boolean> {
		try {
			await this.binding.recheck(force);
			return !this.ending.signal.aborted && this.binding.connection.connected;
		} catch (cause) {
			if (
				!(cause instanceof BrokerNotConnectedError) &&
				this.binding.connection.connected &&
				!this.binding.connectionClosed()
			)
				this.fail(natsFailureReason(cause, "refused"), cause);
			return false;
		}
	}

	get lifetime(): ConsumerObservation {
		return this.owner.observation;
	}

	activate(): Promise<void> {
		if (this.ending.signal.aborted)
			return Promise.reject(new ConsumerEndedError());

		this.opening ??= this.start();
		return this.opening;
	}

	stop(): Promise<void> {
		this.owner.drain();
		return this.close();
	}

	static connectionLost(
		handles: Iterable<NatsConsumer>,
		broker: ConsumerLifetime,
		reason: ConsumerFailureReason,
		cause: unknown,
		stableOwners: readonly ConsumerLifetime[] = [],
	): void {
		const affected = [...handles].filter(
			(handle) => !handle.ending.signal.aborted,
		);
		ConsumerLifetime.failConnection(
			[...affected.map((handle) => handle.owner), ...stableOwners, broker],
			reason,
			cause,
		);
		for (const handle of affected) handle.closeFailed(cause);
	}

	private fail(reason: ConsumerFailureReason, cause: unknown): void {
		if (this.ending.signal.aborted) return;

		this.owner.fail(reason, cause);
		this.closeFailed(cause);
	}

	private closeFailed(cause: unknown): void {
		void this.close().catch(() => {});
		this.probe.consumerStopped({
			subject: this.binding.address.subject,
			durable: this.binding.address.durable,
			error: cause,
		});
	}

	private async start(): Promise<void> {
		try {
			const messages = await this.binding.open();
			this.messages = messages;
			const admission = AbortSignal.any([
				this.ending.signal,
				this.binding.revoked,
			]);
			const health = new ConsumerHealth(
				this.probe,
				this.options.idleHeartbeat,
			).watch(
				messages.status(),
				this.binding.connection,
				this.binding.address.subject,
				this.binding.address.durable,
				() => this.ending.signal.aborted || this.binding.connectionClosed(),
				(notification) => this.notified(notification),
			);
			const drained = new ConsumerDrain(
				this.probe,
				this.options.concurrency,
				this.binding.settlementFor,
			).drain(
				messages,
				this.binding.address,
				(msg) => this.deliver(msg, admission),
				admission,
			);
			this.closed = Promise.all([
				health,
				drained.then(
					() => this.sourceEnded(new ConsumerEndedError()),
					(cause: unknown) => this.sourceEnded(cause),
				),
			]).then(() => {});
			if (this.ending.signal.aborted) {
				messages.stop();
				throw new ConsumerEndedError();
			}

			this.owner.resume();
			if (!this.binding.connection.connected) this.owner.stall();
		} catch (cause) {
			this.fail(natsFailureReason(cause, "failed"), cause);
			throw cause;
		}
	}

	private async deliver(
		msg: DeliveredMessage,
		admission: AbortSignal,
	): Promise<void> {
		if (!this.binding.verified() && !(await this.verify())) return;

		if (admission.aborted || !this.binding.verified()) return;

		if (this.binding.connection.connected) this.owner.resume();
		await this.binding.deliver(msg);
	}

	private sourceEnded(cause: unknown): void {
		if (!this.binding.connectionClosed())
			this.fail(natsFailureReason(cause, "failed"), cause);
	}

	private notified(notification: ConsumerNotification): void {
		switch (notification.type) {
			case "consumer_deleted":
			case "consumer_not_found":
			case "stream_not_found":
				this.fail("missing-topology", notification.type);
				break;
			case "heartbeats_missed":
				this.owner.stall();
				if (this.binding.connection.connected) void this.verify(true);
				break;
			case "heartbeat":
				this.heardFrom();
		}
	}

	private heardFrom(): void {
		if (this.binding.connection.connected && this.binding.verified())
			this.owner.resume();
	}

	private refused(error: PermissionViolationError): void {
		const { stream, durable } = this.binding.address;
		const identity = `${stream.name}.${durable}`;
		if (
			error.operation === "publish" &&
			(error.subject === `$JS.API.CONSUMER.MSG.NEXT.${identity}` ||
				error.subject === `$JS.API.CONSUMER.INFO.${identity}`)
		)
			this.fail("refused", error);
	}

	private close(): Promise<void> {
		if (this.closing) return this.closing;

		this.ending.abort();
		this.unsubscribe();
		this.closing = this.finish();
		return this.closing;
	}

	private async finish(): Promise<void> {
		try {
			this.messages?.stop();
			await this.opening?.catch(() => {});
			await this.closed;
		} catch (cause) {
			this.owner.fail("failed", cause);
			throw cause;
		} finally {
			this.owner.stop();
			this.binding.release();
		}
	}
}
