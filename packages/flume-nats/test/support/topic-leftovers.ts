import { JetStreamInspector } from "./jetstream-inspector";
import { RecordStream } from "./record-stream";

export interface Leftovers {
	readonly streams: readonly string[];
	readonly record: Readonly<Record<string, string>>;
}

export async function topicLeftovers(
	inspector: JetStreamInspector,
	token: string,
): Promise<Leftovers> {
	const record = new RecordStream(inspector.manager);
	const names = await Array.fromAsync(inspector.manager.streams.names());
	const subjects = await record.subjectsOf(token);
	const states = await Promise.all(
		subjects.map(async (subject) => {
			const entry = await record.entry(subject);
			return [subject, entry.value.state] as const;
		}),
	);

	return {
		streams: names
			.filter(
				(name) =>
					name === `flume__${token}` || name.startsWith(`flume__${token}__`),
			)
			.sort(),
		record: Object.fromEntries(states),
	};
}
