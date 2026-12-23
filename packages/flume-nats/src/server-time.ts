import { StreamInfo } from "@nats-io/jetstream";
import { ServerTimeMissingError } from "./server-time-missing-error";

/** The server's clock when it answered with `info`, in ms. */
export function serverTimeMs(info: StreamInfo): number {
	if (info.ts === undefined) throw new ServerTimeMissingError(info.config.name);

	return Date.parse(info.ts);
}
