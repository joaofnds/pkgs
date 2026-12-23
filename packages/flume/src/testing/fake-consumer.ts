import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { Clock } from "../ports/clock";
import {
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import { TopologyLostError } from "../ports/topology-lost-error";
import { FakeConnection } from "./fake-connection";
import { FakeDeliveries } from "./fake-deliveries";
import { FakeGroup, GroupMember } from "./fake-group";
import { FakeServerState } from "./fake-server-state";
import { StopFaults } from "./stop-faults";

export interface FakeConsumerOptions {
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly instanceId: string;
	readonly clock: Clock;
	readonly server: FakeServerState;
	readonly connection: FakeConnection;
	readonly deliveries: FakeDeliveries;
	readonly stops: StopFaults;
}

interface Membership {
	readonly group: FakeGroup;
	readonly member: GroupMember;
}

export class FakeConsumer implements PreparedConsumer {
	readonly lifetime = new ConsumerLifetime("starting");
	readonly sub: Subscription;
	private readonly inFlight = new Set<Promise<void>>();
	private membership?: Membership;
	private lost?: TopologyLostError;

	constructor(private readonly options: FakeConsumerOptions) {
		this.sub = options.sub;
	}

	get reading(): GroupMember | undefined {
		const member = this.membership?.member;

		return member?.stopping ? undefined : member;
	}

	async activate(): Promise<void> {
		if (this.lifetime.state.status !== "starting")
			throw new Error("consumer cannot activate");

		const { sub, instanceId, server, connection } = this.options;
		const group = server.groupOf({ subscription: sub, instanceId });

		if (group) this.join(group);
		else this.markLost(new TopologyLostError({ lost: ["messages"] }));

		this.lifetime.run();

		if (connection.connected) this.endIfLost();
	}

	async stop(): Promise<void> {
		const { stops } = this.options;

		this.membership?.group.quiesce(this.membership.member);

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
		if (this.reading) this.membership?.group.disconnect(this.reading);
	}

	reconnect(): void {
		if (this.reading) this.membership?.group.reconnect(this.reading);
	}

	readFailed(cause: unknown): void {
		if (this.membership?.member.stopped === false)
			this.lifetime.readFailed(cause);
	}

	markLost(cause: TopologyLostError): void {
		this.lost = cause;
	}

	endIfLost(): void {
		if (this.lifetime.state.status !== "running" || this.lost === undefined)
			return;

		this.leaveGroup();
		this.lifetime.fail("lost", this.lost);
	}

	private join(group: FakeGroup): void {
		const { sub, terms, clock, connection, deliveries } = this.options;
		const member = group.join({
			deliver: (msg, finished) => this.run(msg, finished),
			message: (delivery, session) =>
				deliveries.message(sub, delivery, session),
			clock,
			terms,
			slots: sub.slots,
			connected: connection.connected,
		});

		this.membership = { group, member };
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
		const { sub, server, instanceId, connection } = this.options;
		if (sub.delivery !== DeliveryMode.Broadcast) return;

		if (!connection.connected)
			throw new Error("the connection is down, so the position remains");

		server.leavePosition({ subscription: sub, instanceId });
	}

	private leaveGroup(): void {
		this.membership?.group.leave(this.membership.member);
	}
}
