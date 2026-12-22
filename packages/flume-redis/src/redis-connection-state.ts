import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RedisConnection } from "./redis-connection";

export class RedisConnectionState {
	private following = false;
	private up = false;

	constructor(
		private readonly connections: readonly RedisConnection[],
		private readonly probe: GuardedBrokerProbe,
	) {
		for (const connection of connections) {
			connection.on("ready", () => this.observe());
			connection.on("error", () => this.observe());
			connection.on("end", () => this.observe());
		}
	}

	get connected(): boolean {
		return this.connections.every((connection) => connection.isReady);
	}

	follow(): void {
		this.following = true;
		this.up = true;
		this.probe.connected();
	}

	unfollow(): void {
		this.following = false;
	}

	private observe(): void {
		if (!this.following || this.connected === this.up) return;

		this.up = this.connected;
		if (this.up) this.probe.reconnected();
		else this.probe.disconnected();
	}
}
