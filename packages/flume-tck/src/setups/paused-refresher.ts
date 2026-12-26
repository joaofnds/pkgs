import { Flume, SubscriptionHealth } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";

import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { Gate } from "../gate";
import { HolderPause } from "../holder-pause";
import { refreshingOnOneSlot } from "./refreshing-on-one-slot";

export class PausedRefresher {
	readonly app: Flume;
	readonly refresh: SubscriptionHealth;
	readonly handler: CollectingHandler;
	readonly probe = new FakeProbe();
	private readonly pause: HolderPause;
	private readonly released: Gate;

	private constructor(private readonly fixture: ContractFixture) {
		this.pause = fixture.holds.pause();
		this.released = fixture.holds.gate();
		this.handler = fixture.handler(() => this.released.passed);
		this.app = fixture.instance({ pause: this.pause, probe: this.probe });
		this.refresh = refreshingOnOneSlot(fixture, this.app, this.handler);
	}

	static async start(fixture: ContractFixture): Promise<PausedRefresher> {
		const paused = new PausedRefresher(fixture);

		await paused.app.start();

		return paused;
	}

	async hold(payload: string): Promise<void> {
		await this.app.emit(this.fixture.topic, payload);
		await this.fixture.until(
			"the paused instance holds the first message",
			() => this.pause.deliveries.items.length === 1,
		);
	}

	resume(): void {
		this.pause.resume();
		this.released.open();
	}
}
