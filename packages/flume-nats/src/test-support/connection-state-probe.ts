import { NoopBrokerProbe } from "../noop-broker-probe";

export class ConnectionStateProbe extends NoopBrokerProbe {
	readonly readings: boolean[] = [];

	constructor(private readonly readConnected: () => boolean) {
		super();
	}

	override disconnected(): void {
		this.readings.push(this.readConnected());
	}

	override reconnected(): void {
		this.readings.push(this.readConnected());
	}
}
