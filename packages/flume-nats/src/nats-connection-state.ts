import { PermissionViolationError, Status } from "@nats-io/transport-node";

export class NatsConnectionState {
	private up = true;
	private readonly disconnectListeners = new Set<() => void>();
	private readonly denialListeners = new Set<
		(denial: PermissionViolationError) => void
	>();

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

	onPublishDenied(
		listener: (denial: PermissionViolationError) => void,
	): () => void {
		this.denialListeners.add(listener);
		return () => this.denialListeners.delete(listener);
	}

	private async follow(statuses: AsyncIterable<Status>): Promise<void> {
		try {
			for await (const status of statuses) this.observe(status);
		} catch {
			// A stream that throws leaves the state unknown, so it reads disconnected.
		}
		this.up = false;
	}

	private observe(status: Status): void {
		if (status.type === "disconnect") {
			this.up = false;
			for (const listener of this.disconnectListeners) listener();
		} else if (status.type === "reconnect") {
			this.up = true;
		} else if (
			status.type === "error" &&
			status.error instanceof PermissionViolationError &&
			status.error.operation === "publish"
		) {
			for (const listener of this.denialListeners) listener(status.error);
		}
	}
}
