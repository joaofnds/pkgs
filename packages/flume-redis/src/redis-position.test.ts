import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import { positionOf } from "./redis-position";

const FIRST = "00000000000000aa";
const SECOND = "00000000000000bb";

function subscription(delivery: DeliveryMode): Subscription {
	return new Subscription({
		topic: new Topic("orders"),
		namespace: "billing",
		name: "refresh-cache",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery,
	});
}

describe(positionOf, () => {
	it("reads a broadcast subscription through a group of the instance's own, as the instance", () => {
		const sub = subscription(DeliveryMode.Broadcast);

		expect([positionOf(sub, FIRST), positionOf(sub, SECOND)]).toEqual([
			{
				group: `billing:refresh-cache:b:${FIRST}`,
				consumer: FIRST,
			},
			{
				group: `billing:refresh-cache:b:${SECOND}`,
				consumer: SECOND,
			},
		]);
	});

	it("reads a competing subscription through one group and consumer every instance shares", () => {
		const sub = subscription(DeliveryMode.Competing);

		const shared = {
			group: "billing:refresh-cache",
			consumer: "competing",
		};

		expect([positionOf(sub, FIRST), positionOf(sub, SECOND)]).toEqual([
			shared,
			shared,
		]);
	});
});
