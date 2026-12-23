import { DeliveredMessage } from "@joaofnds/flume";
import { JetStreamManager } from "@nats-io/jetstream";
import { storedAtMs } from "./stored-at-ms";

export async function labelPrintParkId(
	manager: JetStreamManager,
	stream: string,
	msg: DeliveredMessage,
): Promise<string> {
	const storedAt = await storedAtMs(manager, stream, Number(msg.id));
	return `park:shipping:label.print:${stream}@${storedAt}:${msg.id}`;
}
