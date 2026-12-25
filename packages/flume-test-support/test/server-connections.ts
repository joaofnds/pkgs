import { BrokerFactory } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";

export class ServerConnections {
	private readonly connected: FakeBroker[] = [];
	private readonly restores: (() => void)[] = [];

	constructor(private readonly server: FakeServer) {}

	readonly broker: BrokerFactory = (instance) => {
		const broker = this.server.connect(instance);

		this.connected.push(broker);

		return broker;
	};

	drop(): void {
		for (const broker of this.connected) {
			this.restores.push(broker.dropConnection());
		}
	}

	restore(): void {
		for (const restore of this.restores.splice(0)) restore();
	}
}
