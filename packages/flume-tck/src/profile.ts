import { Broker, FlumeInstance } from "@joaofnds/flume";

export interface BrokerServer<B extends Broker = Broker> {
	broker(instance: FlumeInstance): B;
	close(): Promise<void>;
}

export interface BrokerProfile<B extends Broker = Broker> {
	readonly name: string;
	readonly deliveryTimeoutMs: number;
	server(): BrokerServer<B>;
}
