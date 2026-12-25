import { Subscription } from "../domain/subscription";
import { TopologyLostError } from "../ports/topology-lost-error";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeConnection } from "./fake-connection";
import { FakeConsumer } from "./fake-consumer";
import { GroupMember } from "./fake-group";

export class FakeConsumers {
	private readonly prepared: FakeConsumer[] = [];

	constructor(private readonly connection: FakeConnection) {}

	get running(): boolean {
		return this.prepared.some(
			(consumer) => consumer.maybeReading() !== undefined,
		);
	}

	add(consumer: FakeConsumer): void {
		this.prepared.push(consumer);
	}

	disconnect(): void {
		for (const consumer of this.prepared) consumer.disconnect();
	}

	reconnect(): void {
		this.endLost();
		for (const consumer of this.prepared) consumer.reconnect();
	}

	lose(
		affected: (sub: Subscription) => boolean,
		cause: TopologyLostError,
	): void {
		for (const consumer of this.prepared) {
			if (affected(consumer.sub)) consumer.markLost(cause);
		}

		if (this.connection.connected) this.endLost();
	}

	failReads(affected: (sub: Subscription) => boolean, cause: unknown): void {
		for (const consumer of this.prepared) {
			if (affected(consumer.sub)) consumer.readFailed(cause);
		}
	}

	isReading(sub: Subscription): boolean {
		return this.maybeLatest(sub) !== undefined;
	}

	receiving(sub: Subscription): GroupMember {
		if (!this.prepared.some((consumer) => consumer.sub.key() === sub.key())) {
			throw new FakeBrokerMisuseError("unregistered-consumer", sub.key());
		}

		const member = this.maybeLatest(sub);
		if (!member) throw new FakeBrokerMisuseError("stopped-consumer", sub.key());

		if (!member.connected) {
			throw new FakeBrokerMisuseError(
				"delivered-while-disconnected",
				sub.key(),
			);
		}

		return member;
	}

	private maybeLatest(sub: Subscription): GroupMember | undefined {
		return this.prepared
			.filter((consumer) => consumer.sub.key() === sub.key())
			.map((consumer) => consumer.maybeReading())
			.findLast((member) => member !== undefined);
	}

	private endLost(): void {
		for (const consumer of this.prepared) consumer.endIfLost();
	}
}
