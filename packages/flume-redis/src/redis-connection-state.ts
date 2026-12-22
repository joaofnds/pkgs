import { observeFailure } from "@joaofnds/flume";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RedisLink } from "./redis-link";

export class RedisConnectionState {
	private readonly dialFailuresReported = new Set<string>();
	private following = false;
	private up = false;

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
		return this.links.every(({ connection }) => connection.isReady);
	}

	follow(): void {
		this.following = true;
		this.up = true;
		this.probe.connected();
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

		this.up = true;
		this.probe.reconnected();
	}

	private lost(cause: unknown): void {
		if (!this.following || !this.up) return;

		this.up = false;
		this.probe.disconnected(cause);
	}
}
