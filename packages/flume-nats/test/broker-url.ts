import { workerServerUrl } from "@joaofnds/flume-test-support";

export function brokerUrl(): string {
	return workerServerUrl("nats", process.env);
}
