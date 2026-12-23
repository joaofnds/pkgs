import { workerServerUrl } from "@joaofnds/flume-test-support";

export function brokerUrl(): string {
	return workerServerUrl("redis", process.env);
}
