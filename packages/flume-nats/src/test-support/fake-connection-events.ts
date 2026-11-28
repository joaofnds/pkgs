import {
	ConnectionEvents,
	ConnectionListener,
	Unsubscribe,
} from "../connection-lifecycle";

export class FakeConnectionEvents implements ConnectionEvents {
	connected = true;
	private readonly listeners = new Set<ConnectionListener>();

	get subscribers(): number {
		return this.listeners.size;
	}

	subscribe(listener: ConnectionListener): Unsubscribe {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	disconnect(): void {
		this.connected = false;
		for (const listener of this.listeners) listener.disconnected();
	}

	reconnect(): void {
		this.connected = true;
		for (const listener of this.listeners) listener.reconnected();
	}
}
