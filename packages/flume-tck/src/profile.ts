import { Broker, BrokerSetting, FlumeInstance, Topic } from "@joaofnds/flume";

export interface BrokerServer<B extends Broker = Broker> {
	broker(instance: FlumeInstance): B;
	/**
	 * Creates the topic outside flume with every broker-enforced setting the
	 * broker has made to differ from flume's declaration, and returns those.
	 */
	createDriftedTopic(topic: Topic): Promise<readonly BrokerSetting[]>;
	close(): Promise<void>;
}

export interface BrokerProfile<B extends Broker = Broker> {
	readonly name: string;
	readonly deliveryTimeoutMs: number;
	server(): BrokerServer<B>;
}
