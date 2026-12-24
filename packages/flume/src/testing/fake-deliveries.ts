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

export interface DeliveryOverrides {
	readonly topic?: Topic;
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];
}

export class FakeDeliveries {
	private readonly delivered: FakeDeliveredMessage[] = [];
	private readonly quietWaiters: (() => void)[] = [];
	private running = 0;
	private toLose = 0;

	constructor(private readonly options: FakeDeliveriesOptions) {}

	get all(): readonly FakeDeliveredMessage[] {
		return this.delivered;
	}

	loseNext(): void {
		this.toLose += 1;
	}

	async idle(): Promise<void> {
		const { clock } = this.options.instance;

		do {
			await this.quiet();
			await clock.turnEnd();
		} while (this.running > 0);
	}

	async run(
		msg: DeliveredMessage,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<void> {
		if (this.toLose > 0) {
			this.toLose -= 1;

			return;
		}

		this.running += 1;
		try {
			await deliver(msg);
		} finally {
			this.running -= 1;
			this.wakeQuiet();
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
			faults: this.options.settlements.copy(),
		});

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
				parkedAtMs: server.adoptClock(instance.clock).now().getTime(),
			});
		} catch (cause) {
			if (cause instanceof TopologyLostError) lost(sub, cause);

			throw cause;
		}
	}

	private quiet(): Promise<void> {
		const quiet = Promise.withResolvers<void>();

		this.quietWaiters.push(quiet.resolve);
		this.wakeQuiet();

		return quiet.promise;
	}

	private wakeQuiet(): void {
		if (this.running > 0) return;

		for (const wake of this.quietWaiters.splice(0)) wake();
	}
}
