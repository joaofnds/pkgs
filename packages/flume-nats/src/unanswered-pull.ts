import { ConsumerNotification } from "@nats-io/jetstream";

const UNANSWERED: ReadonlySet<ConsumerNotification["type"]> = new Set([
	"no_responders",
	"heartbeats_missed",
]);

export async function reportsUnansweredPull(
	notices: AsyncIterable<ConsumerNotification>,
): Promise<boolean> {
	for await (const notice of notices) {
		if (UNANSWERED.has(notice.type)) return true;
	}
	return false;
}
