import { JetStreamManager } from "@nats-io/jetstream";

import { storedMessages } from "./stored-messages";

export async function messageIds(
	manager: JetStreamManager,
	stream: string,
): Promise<string[]> {
	const messages = await storedMessages(manager, stream);
	return messages.map(({ header }) => header.get("Nats-Msg-Id"));
}
