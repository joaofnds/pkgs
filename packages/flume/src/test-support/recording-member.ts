import {
	type ConsumerTerms,
	type DeliveredMessage,
	type RunningConsumer,
	Subscription,
} from "../adapter";
import { FakeBroker } from "../testing/fake-broker";
import { acks } from "./acks";
import { consumeDeclared } from "./consume-declared";

export class RecordingMember {
	private constructor(
		private readonly running: RunningConsumer,
		readonly seen: readonly DeliveredMessage[],
	) {}

	static async join(
		broker: FakeBroker,
		sub: Subscription,
		settle: (msg: DeliveredMessage) => Promise<void> = acks,
		terms?: ConsumerTerms,
	): Promise<RecordingMember> {
		const seen: DeliveredMessage[] = [];
		const running = await consumeDeclared(
			broker,
			sub,
			async (msg) => {
				seen.push(msg);
				await settle(msg);
			},
			terms,
		);

		return new RecordingMember(running, seen);
	}

	attempts(): number[][] {
		return this.seen.map((msg) => [msg.body[0], msg.deliveryCount]);
	}

	bodies(): number[] {
		return this.seen.map((msg) => msg.body[0]);
	}

	stop(): Promise<void> {
		return this.running.stop();
	}
}
