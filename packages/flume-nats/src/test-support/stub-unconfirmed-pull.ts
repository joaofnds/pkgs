import { JetStreamDelivery } from "../nats-delivered-message";
import { Pull } from "../pull-source";
import { StubWaitingPull } from "./stub-waiting-pull";

export class StubUnconfirmedPull implements Pull {
	private readonly waiting = new StubWaitingPull();

	[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		return this.waiting[Symbol.asyncIterator]();
	}

	drain(): void {}

	stop(): void {
		this.waiting.stop();
	}
}
