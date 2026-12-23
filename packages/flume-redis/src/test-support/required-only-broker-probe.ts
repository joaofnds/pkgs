import { BrokerProbe } from "../broker-probe";

export class RequiredOnlyBrokerProbe implements BrokerProbe {
	connected(): void {}
	disconnected(): void {}
	reconnected(): void {}
	dialFailed(): void {}
}
