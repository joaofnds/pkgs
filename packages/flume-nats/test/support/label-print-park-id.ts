import { DeliveredMessage } from "@joaofnds/flume/adapter";
import { JetStreamManager } from "@nats-io/jetstream";

import { storedAtServerMs } from "./stored-at-server-ms";

export async function labelPrintParkId(
	manager: JetStreamManager,
	stream: string,
	msg: DeliveredMessage,
): Promise<string> {
	const storedAt = await storedAtServerMs(manager, stream, Number(msg.id));
	return `park:shipping:label.print:${stream}@${storedAt}:${msg.id}`;
}
