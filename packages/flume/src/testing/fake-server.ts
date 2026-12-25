import { Topic } from "../domain/topic";
import { TypedTopic } from "../domain/typed-topic";
import { FlumeInstance } from "../ports/flume-instance";
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeServerOptions, FakeServerState } from "./fake-server-state";
import { PublishedMessage } from "./published-message";

/** Instances that connect to the same one share its topics. */
export class FakeServer {
	readonly state: FakeServerState;
	private readonly brokers = new Map<string, FakeBroker>();

	/** Pass it as the `broker` of an instance. */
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

	/** The connection of one instance, where a test makes the server misbehave. */
	broker(instanceId: string): FakeBroker {
		const broker = this.brokers.get(instanceId);
		if (!broker) {
			throw new FakeBrokerMisuseError("instance-not-connected", instanceId);
		}

		return broker;
	}

	publishedTo(topic: string | Topic | TypedTopic): readonly PublishedMessage[] {
		return this.state.publishedTo(topic);
	}
}
