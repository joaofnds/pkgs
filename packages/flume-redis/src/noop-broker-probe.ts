import { BrokerProbe } from "./broker-probe";

export class NoopBrokerProbe implements BrokerProbe {
	connected(): void {}
	disconnected(): void {}
	reconnected(): void {}
	connectionAbandoned(): void {}
	reclaimed(): void {}
	reclaimFailed(): void {}
	healthCheckFailed(): void {}
	redrove(): void {}
	consumerStalled(): void {}
	consumerStopped(): void {}
}
