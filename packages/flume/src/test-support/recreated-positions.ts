import { PositionRecreatingConsumer } from "../application/position-recreating-consumer";
import { TopologyEndReason } from "../application/topology-end";
import { Subscription } from "../index";
import { Consumer, DeliveredMessage, RunningConsumer } from "../ports/consumer";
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
	recreate = async (sub: Subscription): Promise<void> => {
		const refusal = this.refusal;

		this.refusal = undefined;
		if (refusal !== undefined) throw refusal;

		this.created.push(sub);
	};

	constructor(private readonly clock: FakeClock) {}

	retireEach(): void {
		this.ending = "retired";
	}

	failNextRecreate(refusal: Error): void {
		this.refusal = refusal;
	}

	failNextEndingRead(refusal: Error): void {
		this.endingRefusal = refusal;
	}

	consumeThrough(
		consumer: Consumer,
		sub: Subscription,
	): Promise<RunningConsumer> {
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

	private async readEnding(): Promise<TopologyEndReason> {
		const refusal = this.endingRefusal;

		this.endingRefusal = undefined;
		if (refusal !== undefined) throw refusal;

		return this.ending;
	}

	private async deliver(msg: DeliveredMessage): Promise<void> {
		this.delivered.push(new TextDecoder().decode(msg.body));
		await msg.ack();
	}
}
