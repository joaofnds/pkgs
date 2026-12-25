import { Subscription } from "../adapter";
import { PositionRecreatingConsumer } from "../application/position-recreating-consumer";
import { TopologyEndReason } from "../application/topology-end";
import { Consumer, DeliveredMessage, RunningConsumer } from "../ports/consumer";
import { TopologyStore } from "../ports/topology-store";
import { consume } from "../testing/consume";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";

export class RecreatedPositions {
	readonly created: Subscription[] = [];
	readonly lost: Subscription[] = [];
	readonly delivered: string[] = [];
	private ending: TopologyEndReason = "lost";
	private refusal?: Error;
	private endingRefusal?: Error;
	private released: Promise<void> = Promise.resolve();
	private handled: Promise<void> = Promise.resolve();

	constructor(
		private readonly topology: TopologyStore,
		private readonly clock: FakeClock,
	) {}

	retireEach(): void {
		this.ending = "retired";
	}

	failNextRecreate(refusal: Error): void {
		this.refusal = refusal;
	}

	holdRecreates(): () => void {
		const held = Promise.withResolvers<void>();

		this.released = held.promise;

		return held.resolve;
	}

	holdHandlers(): () => void {
		const held = Promise.withResolvers<void>();

		this.handled = held.promise;

		return held.resolve;
	}

	failNextEndingRead(refusal: Error): void {
		this.endingRefusal = refusal;
	}

	async consumeThrough(
		consumer: Consumer,
		sub: Subscription,
	): Promise<RunningConsumer> {
		await this.topology.createPosition(sub, "new");
		return consume(
			new PositionRecreatingConsumer({
				consumer,
				endingOf: () => this.readEnding(),
				recreate: (recreated) => this.recreate(recreated),
				lost: (subscription) => this.lost.push(subscription),
				clock: this.clock,
				random: new FakeRandom(),
			}),
			sub,
			(msg) => this.deliver(msg),
		);
	}

	private async recreate(sub: Subscription): Promise<void> {
		const refusal = this.refusal;

		this.refusal = undefined;
		if (refusal !== undefined) throw refusal;

		await this.released;
		await this.topology.createPosition(sub, "new");
		this.created.push(sub);
	}

	private async readEnding(): Promise<TopologyEndReason> {
		const refusal = this.endingRefusal;

		this.endingRefusal = undefined;
		if (refusal !== undefined) throw refusal;

		return this.ending;
	}

	private async deliver(msg: DeliveredMessage): Promise<void> {
		this.delivered.push(new TextDecoder().decode(msg.body));
		await this.handled;
		await msg.ack();
	}
}
