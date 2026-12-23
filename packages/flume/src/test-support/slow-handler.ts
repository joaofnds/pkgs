import { type EventHandler } from "../index";
import { FakeClock } from "../testing/fake-clock";

export class SlowHandler implements EventHandler {
	constructor(
		private readonly clock: FakeClock,
		private readonly runMs: number,
	) {}

	async handle(): Promise<void> {
		this.clock.advance(this.runMs);
	}
}
