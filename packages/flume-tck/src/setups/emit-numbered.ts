import { Flume } from "@joaofnds/flume";

export async function emitNumbered(
	app: Flume,
	topic: string,
	count: number,
): Promise<void> {
	for (let event = 1; event <= count; event += 1) await app.emit(topic, event);
}
