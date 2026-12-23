import { Flume } from "@joaofnds/flume";

export function refreshCacheConsumerOf(flume: Flume): string {
	return `billing__refresh-cache__b__${flume.instanceId}`;
}
