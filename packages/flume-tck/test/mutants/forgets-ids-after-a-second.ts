import { EventId, Topic } from "@joaofnds/flume";
import { FakeServerState } from "@joaofnds/flume/adapter/testing";

const FORGOTTEN_AFTER_MS = 1_000;

export class ForgetsIdsAfterASecond extends FakeServerState {
	private readonly storedAtMs = new Map<string, number>();

	override storedWithinWindow(
		topic: Topic,
		eventId: EventId,
		nowMs: number,
	): boolean {
		const storedAtMs = this.storedAtMs.get(keyOf(topic, eventId));
		return storedAtMs !== undefined && nowMs - storedAtMs < FORGOTTEN_AFTER_MS;
	}

	override markStored(topic: Topic, eventId: EventId, nowMs: number): void {
		this.storedAtMs.set(keyOf(topic, eventId), nowMs);
	}
}

function keyOf(topic: Topic, { producer, value }: EventId): string {
	return [topic.name, producer, value].join("|");
}
