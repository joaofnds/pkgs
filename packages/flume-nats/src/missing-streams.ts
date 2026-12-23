import { Clock, untilAborted } from "@joaofnds/flume";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import { isApiError } from "./is-api-error";

const LOOKUP_LIMIT_MS = 1_000;

export class MissingStreams {
	private readonly lookups = new Map<string, Promise<boolean>>();

	constructor(
		private readonly info: (stream: string) => Promise<unknown>,
		private readonly clock: Clock,
	) {}

	has(stream: string): Promise<boolean> {
		const running = this.lookups.get(stream);
		if (running) return running;

		const lookup = this.reportedMissing(stream).finally(() =>
			this.lookups.delete(stream),
		);

		this.lookups.set(stream, lookup);

		return lookup;
	}

	private async reportedMissing(stream: string): Promise<boolean> {
		const limit = new AbortController();
		const cancelLimit = this.clock.after(LOOKUP_LIMIT_MS, () => limit.abort());

		try {
			await untilAborted(this.info(stream), limit.signal);

			return false;
		} catch (cause) {
			return isApiError(cause, JetStreamApiCodes.StreamNotFound);
		} finally {
			cancelLimit();
		}
	}
}
