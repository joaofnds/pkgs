import {
	ConsumerFailureReason,
	ConsumerLifetime,
	ConsumerObservation,
	DeliveredMessage,
	PreparedConsumer,
} from "@joaofnds/flume";
import { ConsumerNotification } from "@nats-io/jetstream";
import { PermissionViolationError } from "@nats-io/nats-core";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { ConnectionEvents } from "./connection-lifecycle";
import { NatsMessageSource } from "./consumer-drain";
import { ConsumerEndedError } from "./consumer-ended-error";
import { ConsumerHealth } from "./consumer-health";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { ConsumerAddress } from "./nats-address";
import { NatsDeliveredMessage, SettlementFor } from "./nats-delivered-message";
import { natsFailureReason } from "./nats-failure-reason";

interface Binding {
	readonly address: ConsumerAddress;
	readonly replayAddress?: ConsumerAddress;
	readonly recheck: (lifetime: AbortSignal) => void | Promise<void>;
	readonly verified: () => boolean;
	readonly open: (lifetime: AbortSignal) => Promise<NatsMessageSource>;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly connection: ConnectionEvents;
	readonly generation: string;
	readonly settlementFor: SettlementFor;
	readonly connectionClosed: () => boolean;
	readonly release: () => void;
}

export class NatsConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime: ConsumerObservation;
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
			readonly idleHeartbeat: number;
		},
	) {
		const handle = this;
		this.lifetime = Object.freeze({
			get state() {
				const state = handle.owner.state;
				return state.status === "running" && handle.messages?.stalled
					? Object.freeze({ status: "stalled" as const })
					: state;
			},
			terminal: this.owner.terminal,
			observeTerminal: this.owner.observeTerminal.bind(this.owner),
		});
		this.unsubscribe = binding.connection.subscribe({
			disconnected: () => this.owner.stall(),
			reconnected: () => {
				void this.verify();
			},
			refused: (error) => this.refused(error),
		});
	}

	private async verify(): Promise<boolean> {
		try {
			await this.binding.recheck(this.ending.signal);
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
		recoveryCause?: unknown,
	): void {
		const affected = [...handles].filter(
			(handle) => !handle.ending.signal.aborted,
		);
		ConsumerLifetime.failConnection(
			[...affected.map((handle) => handle.owner), ...stableOwners, broker],
			reason,
			cause,
			recoveryCause,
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
			const messages = await this.binding.open(this.ending.signal);
			this.messages = messages;
			const admission = this.ending.signal;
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
			const drained = messages.dispatch(
				async (msg, execution, onDispatch, replay) => {
					if (admission.aborted) return;
					const { topic, instanceId } = this.binding.address;
					const delivery = new NatsDeliveredMessage(
						msg,
						topic,
						instanceId,
						this.binding.settlementFor(msg, admission, execution, replay),
						execution,
						this.binding.generation,
						replay,
					);
					await this.deliver(delivery, admission, onDispatch);
				},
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
		onDispatch: () => void,
	): Promise<void> {
		if (!this.binding.verified() && !(await this.verify())) return;

		if (admission.aborted || !this.binding.verified()) return;

		if (this.binding.connection.connected) this.owner.resume();
		msg.execution?.assertCanInvoke();
		onDispatch();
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
		if (error.operation !== "publish") return;
		for (const address of [this.binding.address, this.binding.replayAddress]) {
			if (!address) continue;
			const identity = `${address.stream.name}.${address.durable}`;
			if (
				error.subject === `$JS.API.CONSUMER.MSG.NEXT.${identity}` ||
				error.subject === `$JS.API.CONSUMER.INFO.${identity}`
			) {
				this.fail("refused", error);
				return;
			}
		}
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
