import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { DeliveredMessage, PreparedConsumer } from "../ports/consumer";
import { FlumeInstance } from "../ports/flume-instance";
import { TopologyLostError } from "../ports/topology-lost-error";
import { FakeConnection } from "./fake-connection";
import { FakeDeliveredMessage } from "./fake-delivered-message";
import { FakeDeliveries } from "./fake-deliveries";
import { FakeGroup, GroupMember } from "./fake-group";
import { FakeServerState } from "./fake-server-state";
import { StopFaults } from "./stop-faults";

export interface FakeConsumerOptions {
	readonly sub: Subscription;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly instance: FlumeInstance;
	readonly server: FakeServerState;
	readonly connection: FakeConnection;
	readonly deliveries: FakeDeliveries;
	readonly stops: StopFaults;
	readonly joined: (consumer: FakeConsumer) => void;
	readonly delivered: (msg: FakeDeliveredMessage) => void;
}

/** One instance's consumer of a subscription, reading as a member of the subscription's group. */
export class FakeConsumer implements PreparedConsumer {
	readonly lifetime = new ConsumerLifetime("starting");
	readonly sub: Subscription;
	private readonly group: FakeGroup;
	private readonly inFlight = new Set<Promise<void>>();
	private member?: GroupMember;
	private lost?: TopologyLostError;

	constructor(private readonly options: FakeConsumerOptions) {
		this.sub = options.sub;
		this.group = options.server.group(options.sub, options.instance.id);
	}

	/** The group member it reads through, until it starts to stop. */
	get reading(): GroupMember | undefined {
		return this.member?.stopping ? undefined : this.member;
	}

	async activate(): Promise<void> {
		if (this.lifetime.state.status !== "starting")
			throw new Error("consumer cannot activate");

		const { sub, instance, connection, deliveries } = this.options;

		this.member = this.group.join({
			deliver: (msg, finished) => this.run(msg, finished),
			message: (delivery, session) => {
				const msg = deliveries.message(sub, delivery, session);

				this.options.delivered(msg);

				return msg;
			},
			clock: instance.clock,
			slots: sub.slots,
			connected: connection.connected,
		});
		this.options.joined(this);
		this.lifetime.run();
	}

	async stop(): Promise<void> {
		const { stops } = this.options;

		if (this.member) this.group.quiesce(this.member);
		await Promise.allSettled(this.inFlight);
		stops.reportReadEnd(this.lifetime);

		try {
			await stops.answered();
			this.leavePosition();
		} finally {
			this.leaveGroup();
			this.lifetime.stop();
		}

		stops.throwIfFailed();
	}

	disconnect(): void {
		if (this.reading) this.group.disconnect(this.reading);
	}

	reconnect(): void {
		if (this.reading) this.group.reconnect(this.reading);
	}

	readFailed(cause: unknown): void {
		if (this.member?.stopped === false) this.lifetime.readFailed(cause);
	}

	/** Remembers that its position is gone, which a consumer on a dropped connection learns only once it is restored. */
	markLost(cause: TopologyLostError): void {
		this.lost = cause;
	}

	endIfLost(): void {
		if (this.lost === undefined) return;

		this.leaveGroup();
		this.lifetime.fail("lost", this.lost);
	}

	private run(msg: DeliveredMessage, finished: () => void): Promise<void> {
		const { deliver, deliveries } = this.options;
		const delivery = deliveries.run({ deliver, msg, finished });
		const settled = () => this.inFlight.delete(delivery);

		this.inFlight.add(delivery);
		delivery.then(settled, settled);

		return delivery;
	}

	private leavePosition(): void {
		const { sub, server, instance, connection } = this.options;
		if (sub.delivery !== DeliveryMode.Broadcast) return;

		if (!connection.connected)
			throw new Error("the connection is down, so the position remains");

		server.leavePosition({ subscription: sub, instanceId: instance.id });
	}

	private leaveGroup(): void {
		if (this.member) this.group.leave(this.member);
	}
}
