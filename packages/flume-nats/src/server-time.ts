import { ServerTimeMissingError } from "./server-time-missing-error";

interface TimedStreamInfo {
	readonly ts?: string;
	readonly config: { readonly name: string };
}

export function serverTimeMs({ ts = "", config }: TimedStreamInfo): number {
	const timeMs = Date.parse(ts);
	if (Number.isNaN(timeMs)) throw new ServerTimeMissingError(config.name);

	return timeMs;
}
