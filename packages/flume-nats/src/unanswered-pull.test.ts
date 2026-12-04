import { describe, expect, it } from "bun:test";
import { ConsumerNotification } from "@nats-io/jetstream";
import { reportsUnansweredPull } from "./unanswered-pull";

async function* noticesOf(
	...notices: ConsumerNotification[]
): AsyncIterable<ConsumerNotification> {
	yield* notices;
}

describe(reportsUnansweredPull, () => {
	it.each<{ failure: string; notice: ConsumerNotification }>([
		{
			failure: "no JetStream server answering",
			notice: { type: "no_responders", code: 503 },
		},
		{
			failure: "heartbeats missed while the pull waited",
			notice: { type: "heartbeats_missed", count: 2 },
		},
	])("reads $failure as an unanswered pull", async ({ notice }) => {
		const notices = noticesOf(
			{ type: "discard", messagesLeft: 1, bytesLeft: 0 },
			notice,
		);

		expect(await reportsUnansweredPull(notices)).toBe(true);
	});

	it.each<{ failure: string; notice: ConsumerNotification }>([
		{
			failure: "a deleted consumer",
			notice: { type: "consumer_deleted", code: 409, description: "" },
		},
		{
			failure: "a missing consumer",
			notice: { type: "consumer_not_found", name: "c", stream: "s", count: 1 },
		},
	])("reads $failure as something else", async ({ notice }) => {
		expect(await reportsUnansweredPull(noticesOf(notice))).toBe(false);
	});

	it("reads a pull that reported nothing as answered", async () => {
		expect(await reportsUnansweredPull(noticesOf())).toBe(false);
	});
});
