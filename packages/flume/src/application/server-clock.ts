import { Clock } from "../ports/clock";
import { TopologyStore } from "../ports/topology-store";

export class ServerClock {
	private aheadMs: number;

	constructor(
		private readonly store: Pick<TopologyStore, "serverTime">,
		private readonly clock: Clock,
	) {
		this.aheadMs = clock.now().getTime() - clock.monotonicNow();
	}

	async sample(): Promise<void> {
		const serverMs = await this.store.serverTime();

		this.aheadMs = serverMs - this.clock.monotonicNow();
	}

	agoMs(ageMs: number): number {
		return this.nowMs() - ageMs;
	}

	remainingMs(untilServerMs: number): number {
		return untilServerMs - this.nowMs();
	}

	private nowMs(): number {
		return this.clock.monotonicNow() + this.aheadMs;
	}
}
