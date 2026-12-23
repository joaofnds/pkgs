import { StreamInfo } from "@nats-io/jetstream";
import { ServerTimeMissingError } from "./server-time-missing-error";

export function serverTimeMs(info: StreamInfo): number {
	if (info.ts === undefined) throw new ServerTimeMissingError(info.config.name);

	return Date.parse(info.ts);
}
