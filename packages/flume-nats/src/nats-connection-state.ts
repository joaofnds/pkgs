import { PermissionViolationError, Status } from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";

type ConnectionStatus = "connected" | "reconnecting" | "closed";

export class NatsConnectionState {
	private status: ConnectionStatus = "connected";
	private readonly changeListeners = new Set<() => void>();
	private readonly denialListeners = new Set<
		(denial: PermissionViolationError) => void
	>();

	constructor(
		statuses: AsyncIterable<Status>,
		private readonly probe: GuardedBrokerProbe,
	) {
		void this.follow(statuses);
	}

	get connected(): boolean {
		return this.status === "connected";
	}

	/** Whether the driver is dialling again, which a closed connection never does. */
	get reconnecting(): boolean {
		return this.status === "reconnecting";
	}

	/** Calls `listener` after the connection drops, comes back or closes. */
	onChange(listener: () => void): () => void {
		this.changeListeners.add(listener);
		return () => this.changeListeners.delete(listener);
	}

	onPublishDenied(
		listener: (denial: PermissionViolationError) => void,
	): () => void {
		this.denialListeners.add(listener);
		return () => this.denialListeners.delete(listener);
	}

	private async follow(statuses: AsyncIterable<Status>): Promise<void> {
		try {
			for await (const status of statuses) this.observe(status);
		} catch (cause) {
			this.probe.statusWatchFailed(cause);
		}
		this.change("closed");
	}

	private change(status: ConnectionStatus): void {
		this.status = status;
		for (const listener of this.changeListeners) listener();
	}

	private observe(status: Status): void {
		if (status.type === "disconnect" && this.connected) {
			this.change("reconnecting");
			this.probe.disconnected();
		} else if (status.type === "reconnect" && this.reconnecting) {
			this.change("connected");
			this.probe.reconnected();
		} else if (
			status.type === "error" &&
			status.error instanceof PermissionViolationError &&
			status.error.operation === "publish"
		) {
			for (const listener of this.denialListeners) listener(status.error);
		}
	}
}
