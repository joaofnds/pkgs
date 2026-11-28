import { PermissionViolationError, Status } from "@nats-io/nats-core";
import { BrokerProbe } from "./broker-probe";

export interface StatusEmitter {
	status(): AsyncIterable<Status>;
}

export interface ConnectionListener {
	disconnected(): void;
	reconnected(): void;
	refused?(cause: PermissionViolationError): void;
}

export type Unsubscribe = () => void;

export interface ConnectionEvents {
	readonly connected: boolean;
	subscribe(listener: ConnectionListener): Unsubscribe;
}

export class ConnectionLifecycle implements ConnectionEvents {
	private readonly listeners = new Set<ConnectionListener>();
	private available = true;

	get connected(): boolean {
		return this.available;
	}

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
				else if (
					status.type === "error" &&
					status.error instanceof PermissionViolationError
				) {
					for (const listener of this.listeners)
						listener.refused?.(status.error);
				}
			}
		} catch {
			// the status stream ends cleanly on close; only a mid-flight connection error throws
		} finally {
			this.listeners.clear();
		}
	}

	private disconnected(): void {
		this.available = false;
		for (const listener of this.listeners) listener.disconnected();
		this.probe.disconnected();
	}

	private reconnected(): void {
		this.available = true;
		for (const listener of this.listeners) listener.reconnected();
		this.probe.reconnected();
	}
}
