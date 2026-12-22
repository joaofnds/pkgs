import { JetStreamManager } from "@nats-io/jetstream";

/** When the server stored one message of a stream. */
export async function storedAtMs(
	manager: JetStreamManager,
	stream: string,
	sequence: number,
): Promise<number> {
	const message = await manager.streams.getMessage(stream, { seq: sequence });
	if (message === null) throw new Error(`no message at ${sequence}`);

	return message.time.getTime();
}
