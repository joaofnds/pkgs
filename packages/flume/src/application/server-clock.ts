import { Clock } from "../ports/clock";
import { TopologyStore } from "../ports/topology-store";

export class ServerClock {
	private offsetMs = 0;

	constructor(
		private readonly store: Pick<TopologyStore, "serverTime">,
		private readonly clock: Clock,
	) {}

	async sample(): Promise<void> {
		const serverMs = await this.store.serverTime();

		this.offsetMs = serverMs - this.clock.now().getTime();
	}

	nowMs(): number {
		return this.clock.now().getTime() + this.offsetMs;
	}
}
