import { ConsumerFailureReason } from "@joaofnds/flume";
import { BrokerProbe } from "./broker-probe";
import { TerminationEmitter, watchTermination } from "./clients";

export interface LifecycleEmitter extends TerminationEmitter {
	on(event: "ready" | "reconnecting", listener: () => void): unknown;
	on(
		event: "error" | "terminated",
		listener: (error: unknown) => void,
	): unknown;
}

interface ConnectionObserver {
	ready(): void;
	reconnecting(): void;
	ended(reason: ConsumerFailureReason, error: unknown): void;
}

type ConnectionState = "idle" | "up" | "down";

export class ClientLifecycle {
	private state: ConnectionState = "idle";
	private stopped = false;

	constructor(private readonly probe: BrokerProbe<unknown>) {}

	watch(
		client: LifecycleEmitter,
		observer?: ConnectionObserver,
		revoke?: () => void,
	): void {
		client.on("ready", () => {
			if (this.stopped) return;
			const first = this.state === "idle";
			this.state = "up";
			observer?.ready();
			if (first) this.probe.connected();
			else this.probe.reconnected();
		});
		client.on("reconnecting", () => {
			if (this.stopped || this.state !== "up") return;

			this.state = "down";
			observer?.reconnecting();
			this.probe.disconnected();
		});
		watchTermination(
			client,
			(reason, error) => {
				if (this.stopped) return;
				this.stopped = true;
				observer?.ended(reason, error);
				if (this.state !== "idle") this.probe.connectionAbandoned(error);
			},
			revoke,
		);
	}

	stop(): void {
		this.stopped = true;
	}
}
