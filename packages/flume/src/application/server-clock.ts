import { Clock } from "../ports/clock";
import { TopologyStore } from "../ports/topology-store";

/**
 * The broker's clock as this instance estimates it: the instance's wall
 * clock plus the offset between the two at the last sample.
 */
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
