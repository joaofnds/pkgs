import { DeliveryMode } from "../domain/delivery-mode";
import { ParkingAddress } from "../domain/parking-address";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { DeliveredMessage } from "../ports/consumer";
import { FlumeInstance } from "../ports/flume-instance";
import { TopologyLostError } from "../ports/topology-lost-error";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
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
	/** Told when a park finds the subscription's topology gone. */
	readonly lost: (sub: Subscription, cause: TopologyLostError) => void;
}

/** One call of a consumer's handler with a delivery. */
export interface DeliveryRun {
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly msg: DeliveredMessage;
	readonly finished: () => void;
}

/** Makes a fake broker's deliveries, and runs each through its consumer. */
export class FakeDeliveries {
	private readonly idleWaiters: (() => void)[] = [];
	private running = 0;
	private toLose = 0;

	constructor(private readonly options: FakeDeliveriesOptions) {}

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
		topic: Topic = sub.topic,
	): FakeDeliveredMessage {
		const delivered = new FakeDeliveredMessage({
			topic,
			id: entry.id,
			body: entry.body,
			deliveryCount,
			storedAtMs: entry.storedAtMs,
			route: entry.route,
			instanceId:
				sub.delivery === DeliveryMode.Broadcast
					? this.options.instance.id
					: undefined,
			binding: this.binding(sub, entry, session),
		});

		this.options.settlements.applyTo(delivered);

		return delivered;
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
			settle: (outcome) => {
				connection.requireConfirming();
				session.settle(outcome);
			},
			handBack: (delayMs) => session.handBack(delayMs),
			extend: () => {
				connection.requireConfirming();
				session.extend();
			},
			publish: async (destination, frame) =>
				this.park(sub, entry, { destination, frame }),
		};
	}

	private park(
		sub: Subscription,
		{ route, id }: GroupEntry,
		{ destination, frame }: { destination: ParkingAddress; frame: Bytes },
	): void {
		const { server, connection, instance, lost } = this.options;

		connection.requireConfirming();
		if (!destination.equals(sub.parkingAddress()))
			throw new FakeBrokerMisuseError("foreign-parking-destination", sub.key());

		try {
			server.park(destination, frame, {
				delivery: `${route}:${id}`,
				parkedAtMs: server.nowMs(instance.clock),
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
