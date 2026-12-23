import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { DeliveredMessage } from "../ports/consumer";
import { FlumeInstance } from "../ports/flume-instance";
import { TopologyLostError } from "../ports/topology-lost-error";
import { FakeConnection } from "./fake-connection";
import {
	DeliveryBinding,
	DeliverySession,
	FakeDeliveredMessage,
} from "./fake-delivered-message";
import { GroupEntry, ReadyDelivery } from "./fake-group";
import { FakeServerState } from "./fake-server-state";
import { SettlementFaults } from "./settlement-faults";

export interface FakeDeliveriesOptions {
	readonly instance: FlumeInstance;
	readonly server: FakeServerState;
	readonly connection: FakeConnection;
	readonly settlements: SettlementFaults;
	readonly lost: (sub: Subscription, cause: TopologyLostError) => void;
}

export interface DeliveryRun {
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly msg: DeliveredMessage;
	readonly finished: () => void;
}

export interface DeliveryOverrides {
	readonly topic?: Topic;
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];
}

export class FakeDeliveries {
	private readonly delivered: FakeDeliveredMessage[] = [];
	private readonly idleWaiters: (() => void)[] = [];
	private running = 0;
	private toLose = 0;

	constructor(private readonly options: FakeDeliveriesOptions) {}

	get all(): readonly FakeDeliveredMessage[] {
		return this.delivered;
	}

	loseNext(): void {
		this.toLose += 1;
	}

	idle(): Promise<void> {
		const idle = Promise.withResolvers<void>();

		this.idleWaiters.push(idle.resolve);
		this.wakeIdle();

		return idle.promise;
	}

	async run({ deliver, msg, finished }: DeliveryRun): Promise<void> {
		if (this.toLose > 0) {
			this.toLose -= 1;
			finished();

			return;
		}

		this.running += 1;
		try {
			await deliver(msg);
		} finally {
			finished();
			this.running -= 1;
			this.wakeIdle();
		}
	}

	message(
		sub: Subscription,
		{ entry, deliveryCount }: ReadyDelivery,
		session: DeliverySession,
		{ topic = sub.topic, invalidFrame }: DeliveryOverrides = {},
	): FakeDeliveredMessage {
		const message = new FakeDeliveredMessage({
			topic,
			id: entry.id,
			body: entry.body,
			deliveryCount,
			storedAtServerMs: entry.storedAtServerMs,
			route: entry.route,
			invalidFrame,
			instanceId:
				sub.delivery === DeliveryMode.Broadcast
					? this.options.instance.id
					: undefined,
			binding: this.binding(sub, entry, session),
		});

		this.options.settlements.applyTo(message);
		this.delivered.push(message);

		return message;
	}

	private binding(
		sub: Subscription,
		entry: GroupEntry,
		session: DeliverySession,
	): DeliveryBinding {
		const { connection } = this.options;

		return {
			isCurrent: () => {
				connection.requireConfirming();

				return session.isCurrent();
			},
			settle: () => {
				connection.requireConfirming();
				session.settle();
			},
			handBack: (delayMs) => session.handBack(delayMs),
			extend: () => {
				connection.requireConfirming();
				session.extend();
			},
			park: async (frame) => this.park(sub, entry, frame),
		};
	}

	private park(
		sub: Subscription,
		{ route, id }: GroupEntry,
		frame: Bytes,
	): void {
		const { server, connection, instance, lost } = this.options;

		connection.requireConfirming();

		try {
			server.park(sub, frame, {
				delivery: `${route}:${id}`,
				parkedAtMs: server.clockFrom(instance.clock).now().getTime(),
			});
		} catch (cause) {
			if (cause instanceof TopologyLostError) lost(sub, cause);

			throw cause;
		}
	}

	private wakeIdle(): void {
		if (this.running > 0) return;

		for (const wake of this.idleWaiters.splice(0)) wake();
	}
}
