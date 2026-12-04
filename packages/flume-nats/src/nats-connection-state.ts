import { Status } from "@nats-io/transport-node";

export class NatsConnectionState {
	private up = true;
	private readonly disconnectListeners = new Set<() => void>();

	constructor(statuses: AsyncIterable<Status>) {
		void this.follow(statuses);
	}

	get connected(): boolean {
		return this.up;
	}

	onDisconnect(listener: () => void): () => void {
		this.disconnectListeners.add(listener);
		return () => this.disconnectListeners.delete(listener);
	}

	private async follow(statuses: AsyncIterable<Status>): Promise<void> {
		try {
			for await (const status of statuses) {
				if (status.type === "disconnect") this.disconnected();
				else if (status.type === "reconnect") this.up = true;
			}
		} catch {
			// A stream that throws leaves the state unknown, so it reads disconnected.
		}
		this.up = false;
	}

	private disconnected(): void {
		this.up = false;
		for (const listener of this.disconnectListeners) listener();
	}
}
