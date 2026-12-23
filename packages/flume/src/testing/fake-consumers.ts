import { Subscription } from "../domain/subscription";
import { TopologyLostError } from "../ports/topology-lost-error";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeConnection } from "./fake-connection";
import { FakeConsumer } from "./fake-consumer";
import { GroupMember } from "./fake-group";

/** Every consumer a fake broker activated, stopped ones included. */
export class FakeConsumers {
	private readonly joined: FakeConsumer[] = [];

	constructor(private readonly connection: FakeConnection) {}

	get running(): boolean {
		return this.joined.some(({ reading }) => reading !== undefined);
	}

	add(consumer: FakeConsumer): void {
		this.joined.push(consumer);
	}

	disconnect(): void {
		for (const consumer of this.joined) consumer.disconnect();
	}

	reconnect(): void {
		this.endLost();
		for (const consumer of this.joined) consumer.reconnect();
	}

	lose(
		affected: (sub: Subscription) => boolean,
		cause: TopologyLostError,
	): void {
		for (const consumer of this.joined)
			if (affected(consumer.sub)) consumer.markLost(cause);

		if (this.connection.connected) this.endLost();
	}

	failReads(affected: (sub: Subscription) => boolean, cause: unknown): void {
		for (const consumer of this.joined)
			if (affected(consumer.sub)) consumer.readFailed(cause);
	}

	isReading(sub: Subscription): boolean {
		return this.latest(sub) !== undefined;
	}

	/** The member the subscription's newest consumer reads through, or the misuse of delivering where none can take a delivery. */
	receiving(sub: Subscription): GroupMember {
		if (!this.joined.some((consumer) => consumer.sub.key() === sub.key()))
			throw new FakeBrokerMisuseError("unregistered-consumer", sub.key());

		const member = this.latest(sub);
		if (!member) throw new FakeBrokerMisuseError("stopped-consumer", sub.key());

		if (!member.connected)
			throw new FakeBrokerMisuseError(
				"delivered-while-disconnected",
				sub.key(),
			);

		return member;
	}

	private latest(sub: Subscription): GroupMember | undefined {
		return this.joined.findLast(
			(consumer) =>
				consumer.sub.key() === sub.key() && consumer.reading !== undefined,
		)?.reading;
	}

	private endLost(): void {
		for (const consumer of this.joined) consumer.endIfLost();
	}
}
