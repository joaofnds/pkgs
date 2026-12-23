import { FlumeInstance } from "../ports/flume-instance";
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeServerState } from "./fake-server-state";

/** A broker server in memory, which each instance connects to through a broker of its own. */
export class FakeServer extends FakeServerState {
	private readonly brokers = new Map<string, FakeBroker>();

	readonly connect = (instance: FlumeInstance): FakeBroker => {
		if (this.brokers.has(instance.id))
			throw new FakeBrokerMisuseError("instance-connected", instance.id);

		const broker = new FakeBroker(instance, this);

		this.brokers.set(instance.id, broker);

		return broker;
	};

	broker(instanceId: string): FakeBroker {
		const broker = this.brokers.get(instanceId);
		if (!broker)
			throw new FakeBrokerMisuseError("instance-not-connected", instanceId);

		return broker;
	}
}
