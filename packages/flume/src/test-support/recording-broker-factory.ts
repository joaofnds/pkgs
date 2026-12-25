import { type FlumeInstance } from "../adapter";
import { FakeBroker } from "../testing/fake-broker";
import { FakeServer } from "../testing/fake-server";

export class RecordingBrokerFactory {
	readonly built: FlumeInstance[] = [];
	private readonly server = new FakeServer();

	readonly connect = (instance: FlumeInstance): FakeBroker => {
		this.built.push(instance);
		return this.server.connect(instance);
	};
}
