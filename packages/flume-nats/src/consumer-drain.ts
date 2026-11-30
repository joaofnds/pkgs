import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
	DeliveryAdmissionError,
	DeliveryBatch,
	DeliveryBinding,
	DeliveryExecution,
	guardDeliveryExecution,
} from "@joaofnds/flume";
import {
	Consumer,
	ConsumerMessages,
	ConsumerNotification,
	JetStreamError,
	JsMsg,
} from "@nats-io/jetstream";
import { JetStreamStatusError } from "@nats-io/jetstream/internal";
import { QueuedIteratorImpl } from "@nats-io/nats-core/internal";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { DeliveryFailurePoint } from "./broker-probe";
import { ConnectionEvents } from "./connection-lifecycle";
import {
	fetchOptionsFor,
	minimumFetchExpiresMs,
	pullHeartbeatMs,
} from "./consume-options";
import { jittered } from "./jitter";
import {
	capacityRefusal,
	isJetStreamTemporarilyUnavailable,
	retryableInspection,
} from "./nats-failure-reason";
import { PullRoute } from "./nats-pull-routes";
import { PullReplyInbox } from "./pull-reply-inbox";

export type Dispatch = (
	msg: JsMsg,
	execution: DeliveryExecution,
	onDispatch: () => void,
	replay?: "replay",
) => Promise<void>;

export interface NatsMessageSource {
	readonly stalled: boolean;
	dispatch(deliver: Dispatch): Promise<void>;
	stop(): void;
	status(): AsyncIterable<ConsumerNotification>;
}

interface ConsumerDrainOptions {
	readonly binding: DeliveryBinding;
	readonly slots: number;
	readonly idleHeartbeat: number;
	readonly inbox: PullReplyInbox;
	readonly durable: Consumer;
	readonly select?: (count: number, epoch: AbortSignal) => Promise<PullRoute>;
	readonly connection: ConnectionEvents;
	readonly verifiedSocket: (force?: boolean) => Promise<Socket>;
	readonly report: (
		error: unknown,
		point: DeliveryFailurePoint,
		replay?: "replay",
	) => void;
	readonly atPendingLimit: (
		epoch: AbortSignal,
		replay?: "replay",
	) => Promise<boolean>;
	readonly reportStall: (
		reason: "execution_slots" | "max_ack_pending" | "topology_unavailable",
	) => void;
	readonly observe?: (sequence: number) => void;
}

const pullFailure = { stage: "pull", dispatchEntered: false } as const;

export class ConsumerDrain implements NatsMessageSource {
	private readonly notices = new QueuedIteratorImpl<ConsumerNotification>();
	private readonly options: ReturnType<typeof fetchOptionsFor>;
	private readonly unsubscribe: () => void;
	private failure?: unknown;
	private inspection?: Promise<void>;
	private inspectingPending = false;
	private pendingLimit = false;
	private needsInspection = false;
	private deliverySequence = 0;
	private readonly stopWatchingStalls: () => void;
	private readonly stopped = new AbortController();
	private ready = Promise.withResolvers<void>();
	private current?: ConsumerMessages;
	private disconnected = false;
	private receiving = new AbortController();
	constructor(private readonly config: ConsumerDrainOptions) {
		const { slots, idleHeartbeat, binding, connection } = config;
		this.options = fetchOptionsFor(slots, idleHeartbeat, binding.maxPullWaitMs);
		this.disconnected = !connection.connected;
		this.stopWatchingStalls = binding.observeStall((stalled) => {
			if (stalled) this.config.reportStall("execution_slots");
		});
		this.unsubscribe = connection.subscribe({
			disconnected: () => {
				this.disconnected = true;
				this.receiving.abort(new BrokerNotConnectedError());
				this.current?.stop();
			},
			reconnected: () => {
				this.disconnected = false;
				this.receiving = new AbortController();
				this.ready.resolve();
				this.ready = Promise.withResolvers<void>();
			},
		});
	}

	get stalled(): boolean {
		return (
			this.needsInspection || this.config.binding.stalled || this.pendingLimit
		);
	}

	status() {
		return this.notices;
	}

	async dispatch(deliver: Dispatch): Promise<void> {
		try {
			while (!this.stopped.signal.aborted) {
				if (this.disconnected) await this.ready.promise;
				if (this.stopped.signal.aborted) break;
				if (this.needsInspection) {
					try {
						await this.config.verifiedSocket(true);
						this.needsInspection = false;
					} catch (error) {
						if (this.stopped.signal.aborted || this.disconnected) continue;
						if (!retryableInspection(error)) throw error;
						// Only one authenticated inspection per binding can run at a
						// time. A healthy reply is required before another native pull.
						await delay(
							jittered(this.options.idle_heartbeat, Math.random()),
							undefined,
							{
								signal: this.stopped.signal,
							},
						).catch((error) => {
							if (!this.stopped.signal.aborted) throw error;
						});
						continue;
					}
				}
				if (this.stopped.signal.aborted) break;
				const batch = await this.reserve();
				if (this.inspection) await this.inspection;
				if (this.failure || this.needsInspection) {
					batch.release();
					if (this.failure) throw this.failure;
					continue;
				}
				try {
					await this.pull(batch, deliver);
				} catch (error) {
					if (this.stopped.signal.aborted || this.disconnected) continue;
					if (
						isJetStreamTemporarilyUnavailable(error) ||
						(error instanceof JetStreamStatusError &&
							(error.code === 503 ||
								(error.code === 409 && error.message === "leadership change")))
					) {
						// The durable can survive an interrupted NEXT. Verify its full
						// registration before routing another pull after an election.
						this.requireInspection();
						await delay(
							jittered(this.options.idle_heartbeat, Math.random()),
							undefined,
							{
								signal: this.stopped.signal,
							},
						).catch((cause) => {
							if (!this.stopped.signal.aborted) throw cause;
						});
						continue;
					}
					// Pinned jetstream 3.4 terminates each non-ordered finite fetch
					// with this error after emitting its missed-heartbeat notification.
					if (
						error instanceof JetStreamError &&
						error.message === "heartbeats missed"
					) {
						this.needsInspection = true;
						continue;
					}
					if (
						error instanceof DeliveryAdmissionError &&
						error.reason === "lease"
					)
						this.config.report(error, pullFailure);
					else if (!retryableInspection(error)) throw error;
					// Let the event loop advance after a missed pull window or a socket
					// that has disappeared ahead of its asynchronous disconnect event.
					await new Promise<void>((wake) => setTimeout(wake, 50));
				}
			}
		} finally {
			this.notices.stop();
		}
	}

	private async reserve(): Promise<DeliveryBatch> {
		// At saturation there is no outstanding pull to report a deleted
		// durable. Continue read-only inspection while the application holds it.
		const watchdog = setInterval(() => this.inspect(), this.options.expires);
		try {
			return await this.config.binding.reserve(this.config.slots);
		} catch (cause) {
			throw this.failure ?? cause;
		} finally {
			clearInterval(watchdog);
		}
	}

	private requireInspection(): void {
		if (this.needsInspection) return;
		this.needsInspection = true;
		this.config.reportStall("topology_unavailable");
	}

	private inspect(): void {
		if (this.disconnected || this.inspection) return;
		const epoch = this.receiving.signal;
		this.inspection = this.config
			.verifiedSocket(true)
			.then(() => {
				if (!epoch.aborted) this.needsInspection = false;
			})
			.catch((cause) => {
				if (epoch.aborted || this.stopped.signal.aborted) return;
				// The connection refuses for capacity before asking the server, when any
				// binding's pending ACK holds its control credit or its inspection queue
				// is full. Stalling on that refusal reports a live binding.
				if (capacityRefusal(cause)) return;
				if (retryableInspection(cause)) {
					this.requireInspection();
					return;
				}
				this.failure = cause;
				this.stop();
			})
			.finally(() => {
				this.inspection = undefined;
			});
	}

	private async pull(batch: DeliveryBatch, deliver: Dispatch): Promise<void> {
		let retire = () => batch.release();
		try {
			if (this.stopped.signal.aborted || this.disconnected) return;
			const socket = await this.config.verifiedSocket();
			const epoch = this.receiving.signal;
			const current = () => this.config.inbox.isCurrent(socket);
			const assertSocket = () => {
				if (!current()) throw new BrokerNotConnectedError();
			};
			const closed = () =>
				this.stopped.signal.aborted || epoch.aborted || !current();
			if (closed()) return;
			const route: PullRoute = this.config.select
				? await this.config.select(batch.count, epoch)
				: { durable: this.config.durable, count: batch.count };
			if (closed()) return;
			const expires = Math.min(
				this.options.expires,
				route.maxExpires ?? Infinity,
				batch.remainingPullWaitMs(),
			);
			if (expires < minimumFetchExpiresMs)
				throw new DeliveryAdmissionError("lease");
			let expired = false;
			retire = this.config.inbox.begin(
				socket,
				batch,
				expires,
				epoch,
				() => {
					expired = true;
					this.current?.stop();
				},
				route.count,
				route.noWait ? () => this.current?.stop() : undefined,
			);
			const source = await route.durable.fetch({
				...this.options,
				max_messages: route.count,
				expires,
				idle_heartbeat: pullHeartbeatMs(expires),
			});
			this.current = source;
			const forward = this.forward(source);
			const before = this.deliverySequence;
			if (closed()) source.stop();
			try {
				for await (const msg of source) {
					if (closed()) continue;
					if (!route.replay) this.observeDelivery(msg);
					this.deliverySequence++;
					this.pendingLimit = false;
					let dispatchEntered = false;
					void batch
						.run(
							(execution) =>
								deliver(
									msg,
									guardDeliveryExecution(execution, assertSocket),
									() => {
										dispatchEntered = true;
									},
									route.replay,
								),
							epoch,
						)
						.catch((error) => {
							if (this.stopped.signal.aborted) return;
							this.config.report(
								error,
								deliveryFailurePoint(msg, dispatchEntered),
								route.replay,
							);
						});
				}
			} finally {
				source.stop();
				await forward;
				this.current = undefined;
			}
			if (expired) throw new DeliveryAdmissionError("lease");
			if (before === this.deliverySequence && !closed())
				this.inspectPending(epoch, before, route.replay);
		} finally {
			retire();
		}
	}

	private observeDelivery(msg: JsMsg): void {
		if (!this.config.observe) return;
		try {
			this.config.observe(msg.seq);
		} catch {
			// An unreadable native delivery record must not end the pull loop.
		}
	}

	private inspectPending(
		epoch: AbortSignal,
		sequence: number,
		replay?: "replay",
	) {
		if (this.inspectingPending) return;
		this.inspectingPending = true;
		void this.config
			.atPendingLimit(epoch, replay)
			.then((stalled) => {
				if (
					epoch.aborted ||
					this.stopped.signal.aborted ||
					sequence !== this.deliverySequence
				)
					return;
				if (!this.pendingLimit && stalled)
					this.config.reportStall("max_ack_pending");
				this.pendingLimit = stalled;
			})
			.catch((error) => {
				if (!epoch.aborted && !this.stopped.signal.aborted)
					this.config.report(error, pullFailure);
			})
			.finally(() => {
				this.inspectingPending = false;
			});
	}

	private async forward(source: ConsumerMessages) {
		for await (const event of source.status()) this.notices.push(event);
	}
	stop() {
		if (this.stopped.signal.aborted) return;
		this.stopped.abort();
		this.receiving.abort();
		this.unsubscribe();
		this.stopWatchingStalls();
		this.ready.resolve();
		this.config.binding.close();
		this.current?.stop();
		this.notices.stop();
	}
}

/** JetStream decodes the ACK reply subject lazily when reading the sequence. */
export function deliveryFailurePoint(
	msg: Pick<JsMsg, "seq">,
	dispatchEntered: boolean,
): DeliveryFailurePoint {
	const point = { stage: "delivery", dispatchEntered } as const;
	try {
		const seq = msg.seq;
		if (Number.isSafeInteger(seq) && seq > 0)
			return { ...point, position: String(seq) };
	} catch {
		// An unreadable native position must still produce a scoped failure.
	}
	return point;
}
