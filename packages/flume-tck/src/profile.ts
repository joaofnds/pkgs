import { Broker } from "@joaofnds/flume";

export interface BrokerProfile<B extends Broker = Broker> {
	readonly name: string;
	readonly deliveryTimeoutMs: number;
	connect(): Promise<B>;
	disconnect(broker: B): Promise<void>;
}
