import {
	ConnectionError,
	PermissionViolationError,
	Status,
} from "@nats-io/transport-node";

import { GuardedBrokerProbe } from "./guarded-broker-probe";

type ConnectionStatus = "connected" | "reconnecting" | "closed";

export class NatsConnectionState {
	private status: ConnectionStatus = "connected";
	private refusal?: Error;
	private readonly refusalsReported = new Set<string>();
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

	get reconnecting(): boolean {
		return this.status === "reconnecting";
	}

	get dialFailure(): unknown {
		return this.reconnecting ? this.refusal : undefined;
	}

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
			this.lost(status.server);
		} else if (status.type === "reconnect" && this.reconnecting) {
			this.returned();
		} else if (status.type === "error") {
			this.answered(status.error);
		} else if (status.type === "ping" && this.connected) {
			this.refusal = undefined;
		}
	}

	private lost(server: string): void {
		const cause =
			this.refusal ?? new ConnectionError(`lost the connection to ${server}`);

		this.refusal = undefined;
		this.change("reconnecting");
		this.probe.disconnected(cause);
	}

	private returned(): void {
		this.refusal = undefined;
		this.refusalsReported.clear();
		this.change("connected");
		this.probe.reconnected();
	}

	private answered(error: Error): void {
		if (!(error instanceof PermissionViolationError)) {
			this.refused(error);
		} else if (error.operation === "publish") {
			for (const listener of this.denialListeners) listener(error);
		}
	}

	private refused(refusal: Error): void {
		this.refusal = refusal;
		if (this.connected || this.refusalsReported.has(refusal.message)) return;

		this.refusalsReported.add(refusal.message);
		this.probe.dialFailed(refusal);
	}
}
