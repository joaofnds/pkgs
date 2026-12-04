import { Status } from "@nats-io/transport-node";

export class NatsConnectionState {
	private up = true;

	constructor(statuses: AsyncIterable<Status>) {
		void this.follow(statuses);
	}

	get connected(): boolean {
		return this.up;
	}

	private async follow(statuses: AsyncIterable<Status>): Promise<void> {
		try {
			for await (const status of statuses) {
				if (status.type === "disconnect") this.up = false;
				else if (status.type === "reconnect") this.up = true;
			}
		} catch {
			// A stream that throws leaves the state unknown, so it reads disconnected.
		}
		this.up = false;
	}
}
