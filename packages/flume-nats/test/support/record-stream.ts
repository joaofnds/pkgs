import { SystemClock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import {
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamManager,
	StoredMsg,
} from "@nats-io/jetstream";

const RECORD_STREAM = "flume_topology";
const SERVER_CLOCK_WAIT_MS = 10_000;
const systemClock = new SystemClock();

export interface StoredRecord {
	readonly declaredAt: number;
	readonly state: string;
	readonly [field: string]: unknown;
}

export interface RecordEntry {
	readonly seq: number;
	readonly value: StoredRecord;
}

export class RecordStream {
	constructor(private readonly manager: JetStreamManager) {}

	async serverTimeMs(): Promise<number> {
		const info = await this.manager.streams.info(RECORD_STREAM);
		if (info.ts === undefined) {
			throw new Error("stream info carries no server time");
		}

		return Date.parse(info.ts);
	}

	serverPast(ms: number): Promise<void> {
		return pollUntil(
			`server time passes ${ms}`,
			async () => {
				const nowMs = await this.serverTimeMs();

				return nowMs > ms;
			},
			SERVER_CLOCK_WAIT_MS,
			systemClock,
		);
	}

	async last(subject: string): Promise<StoredMsg> {
		const stored = await this.manager.streams.getMessage(RECORD_STREAM, {
			last_by_subj: subject,
		});
		if (stored === null) throw new Error(`no record entry on ${subject}`);

		return stored;
	}

	async entry(subject: string): Promise<RecordEntry> {
		const stored = await this.last(subject);
		return { seq: stored.seq, value: stored.json<StoredRecord>() };
	}

	async subjectsOf(token: string): Promise<string[]> {
		const info = await this.manager.streams.info(RECORD_STREAM, {
			subjects_filter: ">",
		});
		return Object.keys(info.state.subjects ?? {})
			.filter((subject) => subject.split(".")[2] === token)
			.sort();
	}

	async delete(): Promise<void> {
		await this.manager.streams.delete(RECORD_STREAM).catch((error: unknown) => {
			if (
				!(error instanceof JetStreamApiError) ||
				error.code !== JetStreamApiCodes.StreamNotFound
			) {
				throw error;
			}
		});
	}
}
