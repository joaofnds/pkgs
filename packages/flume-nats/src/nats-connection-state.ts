import { PermissionViolationError, Status } from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";

export class NatsConnectionState {
	private up = true;
	private dropped = 0;
	private readonly disconnectListeners = new Set<() => void>();
	private readonly reconnectListeners = new Set<() => void>();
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
		return this.up;
	}

	/** How many times the connection has dropped since it was dialled. */
	get drops(): number {
		return this.dropped;
	}

	onDisconnect(listener: () => void): () => void {
		this.disconnectListeners.add(listener);
		return () => this.disconnectListeners.delete(listener);
	}

	onReconnect(listener: () => void): () => void {
		this.reconnectListeners.add(listener);
		return () => this.reconnectListeners.delete(listener);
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
			this.drop();
		} catch (cause) {
			this.drop();
			this.probe.statusWatchFailed(cause);
		}
	}

	private drop(): void {
		this.up = false;
		this.dropped += 1;
	}

	private observe(status: Status): void {
		if (status.type === "disconnect") {
			this.drop();
			this.probe.disconnected();
			for (const listener of this.disconnectListeners) listener();
		} else if (status.type === "reconnect") {
			this.up = true;
			this.probe.reconnected();
			for (const listener of this.reconnectListeners) listener();
		} else if (
			status.type === "error" &&
			status.error instanceof PermissionViolationError &&
			status.error.operation === "publish"
		) {
			for (const listener of this.denialListeners) listener(status.error);
		}
	}
}
