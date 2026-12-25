import { JetStreamManager, StoredMsg } from "@nats-io/jetstream";

export async function storedMessages(
	manager: JetStreamManager,
	stream: string,
): Promise<StoredMsg[]> {
	const info = await manager.streams.info(stream);
	if (info.state.messages === 0) return [];

	const messages: StoredMsg[] = [];

	for (let seq = info.state.first_seq; seq <= info.state.last_seq; seq++) {
		const message = await manager.streams.getMessage(stream, { seq });
		if (message !== null) messages.push(message);
	}

	return messages;
}
