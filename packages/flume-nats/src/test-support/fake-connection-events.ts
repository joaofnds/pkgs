import {
	ConnectionEvents,
	ConnectionListener,
	Unsubscribe,
} from "../connection-lifecycle";

export class FakeConnectionEvents implements ConnectionEvents {
	private readonly listeners = new Set<ConnectionListener>();

	get subscribers(): number {
		return this.listeners.size;
	}

	subscribe(listener: ConnectionListener): Unsubscribe {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	disconnect(): void {
		for (const listener of this.listeners) listener.disconnected();
	}

	reconnect(): void {
		for (const listener of this.listeners) listener.reconnected();
	}
}
