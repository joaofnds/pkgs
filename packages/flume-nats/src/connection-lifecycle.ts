import { Status } from "@nats-io/nats-core";
import { BrokerProbe } from "./broker-probe";

export interface StatusEmitter {
	status(): AsyncIterable<Status>;
}

export interface ConnectionListener {
	disconnected(): void;
	reconnected(): void;
}

export type Unsubscribe = () => void;

export interface ConnectionEvents {
	subscribe(listener: ConnectionListener): Unsubscribe;
}

export class ConnectionLifecycle implements ConnectionEvents {
	private readonly listeners = new Set<ConnectionListener>();

	constructor(private readonly probe: BrokerProbe) {}

	subscribe(listener: ConnectionListener): Unsubscribe {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async watch(source: StatusEmitter): Promise<void> {
		try {
			for await (const status of source.status()) {
				if (status.type === "disconnect") this.disconnected();
				else if (status.type === "reconnect") this.reconnected();
			}
		} catch {
			// the status stream ends cleanly on close; only a mid-flight connection error throws
		}
	}

	private disconnected(): void {
		this.probe.disconnected();
		for (const listener of this.listeners) listener.disconnected();
	}

	private reconnected(): void {
		this.probe.reconnected();
		for (const listener of this.listeners) listener.reconnected();
	}
}
