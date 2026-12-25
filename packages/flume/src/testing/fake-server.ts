import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { FlumeInstance } from "../ports/flume-instance";
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeServerOptions, FakeServerState } from "./fake-server-state";
import { PublishedMessage } from "./published-message";

export class FakeServer {
	readonly state: FakeServerState;
	private readonly brokers = new Map<string, FakeBroker>();

	readonly connect = (instance: FlumeInstance): FakeBroker => {
		if (this.brokers.has(instance.id)) {
			throw new FakeBrokerMisuseError("instance-connected", instance.id);
		}

		const broker = new FakeBroker(instance, this.state);

		this.brokers.set(instance.id, broker);

		return broker;
	};

	constructor(options: FakeServerOptions = {}) {
		this.state = new FakeServerState(options);
	}

	get published(): readonly PublishedMessage[] {
		return this.state.published;
	}

	reset(): void {
		this.state.reset();
		this.brokers.clear();
	}

	broker(instanceId: string): FakeBroker {
		const broker = this.brokers.get(instanceId);
		if (!broker) {
			throw new FakeBrokerMisuseError("instance-not-connected", instanceId);
		}

		return broker;
	}

	publishedTo(topic: Topic | string): readonly PublishedMessage[] {
		return this.state.publishedTo(topic);
	}

	parkedBy(subscription: SubscriptionAddress): readonly Bytes[] {
		return this.state.parkedBy(subscription);
	}
}
