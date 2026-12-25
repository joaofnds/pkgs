import { FlumeInstance } from "../adapter";
import { FakeServerState } from "../testing/fake-server-state";
import { RecoveringBroker } from "./recovering-broker";

export class RecoveringBrokers {
	readonly opened: RecoveringBroker[] = [];

	constructor(private readonly server: FakeServerState) {}

	readonly connect = (instance: FlumeInstance): RecoveringBroker => {
		const broker = new RecoveringBroker(instance, this.server);

		this.opened.push(broker);

		return broker;
	};
}
