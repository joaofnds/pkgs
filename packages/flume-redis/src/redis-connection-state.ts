import { observeFailure } from "@joaofnds/flume";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RedisLink } from "./redis-link";

export class RedisConnectionState {
	private readonly dialFailuresReported = new Set<string>();
	private following = false;
	private reported?: "connected" | "disconnected";

	constructor(
		private readonly links: readonly RedisLink[],
		private readonly probe: GuardedBrokerProbe,
	) {
		for (const link of links) {
			link.observe({
				ready: () => this.opened(),
				lost: (cause) => this.lost(cause),
			});
			this.reportDials(link);
		}
	}

	get connected(): boolean {
		return this.links.every(({ isOpen }) => isOpen);
	}

	/** Reports `connected` as soon as every connection is open. */
	follow(): void {
		this.following = true;
		this.reported = undefined;
		this.opened();
	}

	unfollow(): void {
		this.following = false;
	}

	/** Reports each message once until a connection opens, since every connection meets the same outage and dials on its own. */
	reportDials(link: RedisLink): void {
		link.observe({
			ready: () => this.dialFailuresReported.clear(),
			dialFailed: (cause) => {
				const { message } = observeFailure(cause);
				if (this.dialFailuresReported.has(message)) return;

				this.dialFailuresReported.add(message);
				this.probe.dialFailed(cause);
			},
		});
	}

	private opened(): void {
		if (!this.following || !this.connected) return;

		const returned = this.reported === "disconnected";
		this.reported = "connected";
		if (returned) this.probe.reconnected();
		else this.probe.connected();
	}

	private lost(cause: unknown): void {
		if (!this.following || this.reported !== "connected") return;

		this.reported = "disconnected";
		this.probe.disconnected(cause);
	}
}
