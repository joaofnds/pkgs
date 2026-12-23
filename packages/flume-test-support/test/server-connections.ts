import { BrokerFactory } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";

export class ServerConnections {
	private readonly connected: FakeBroker[] = [];

	constructor(private readonly server: FakeServer) {}

	readonly broker: BrokerFactory = (instance) => {
		const broker = this.server.connect(instance);

		this.connected.push(broker);

		return broker;
	};

	drop(): void {
		for (const broker of this.connected) broker.dropConnection();
	}

	restore(): void {
		for (const broker of this.connected) broker.restoreConnection();
	}
}
