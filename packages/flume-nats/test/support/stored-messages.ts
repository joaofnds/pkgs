import { JetStreamManager, StoredMsg } from "@nats-io/jetstream";

export async function storedMessages(
	manager: JetStreamManager,
	stream: string,
): Promise<StoredMsg[]> {
	const { state } = await manager.streams.info(stream);
	if (state.messages === 0) return [];

	const messages: StoredMsg[] = [];

	for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
		const message = await manager.streams.getMessage(stream, { seq });
		if (message !== null) messages.push(message);
	}

	return messages;
}
