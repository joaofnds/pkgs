import { Flume } from "@joaofnds/flume";

export async function emitUnderOwnIds(
	app: Flume,
	topic: string,
	ids: readonly string[],
): Promise<void> {
	for (const id of ids) await app.emit(topic, id, { id });
}
