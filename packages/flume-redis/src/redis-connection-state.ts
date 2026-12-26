import { observeFailure } from "@joaofnds/flume/adapter";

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
			link.onReady(() => this.opened());
			link.onLost((cause) => this.lost(cause));
			this.reportDials(link);
		}
	}

	get connected(): boolean {
		return this.links.every(({ isOpen }) => isOpen);
	}

	follow(): void {
		this.following = true;
		this.reported = undefined;
		this.opened();
	}

	unfollow(): void {
		this.following = false;
	}

	reportDials(link: RedisLink): void {
		link.onReady(() => this.dialFailuresReported.clear());
		link.onDialFailed((cause) => {
			const failure = observeFailure(cause);
			if (this.dialFailuresReported.has(failure.message)) return;

			this.dialFailuresReported.add(failure.message);
			this.probe.dialFailed(cause);
		});
	}

	private opened(): void {
		if (!this.following || !this.connected) return;

		const returned = this.reported === "disconnected";

		this.reported = "connected";
		if (returned) {
			this.probe.reconnected();
		} else {
			this.probe.connected();
		}
	}

	private lost(cause: unknown): void {
		if (!this.following || this.reported !== "connected") return;

		this.reported = "disconnected";
		this.probe.disconnected(cause);
	}
}
