import { FlumeInstance } from "../adapter";
import { FakeServer } from "../testing/fake-server";
import { RecoveringBroker } from "./recovering-broker";

export class RecoveringBrokers {
	readonly opened: RecoveringBroker[] = [];

	constructor(private readonly server: FakeServer) {}

	readonly connect = (instance: FlumeInstance): RecoveringBroker => {
		const broker = new RecoveringBroker(instance, this.server);

		this.opened.push(broker);

		return broker;
	};
}
