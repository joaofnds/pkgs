import { FakeProbe } from "../testing/fake-probe";

export class EndWatchingProbe extends FakeProbe {
	constructor(private readonly watched: () => void) {
		super();
	}

	override subscriptionEnded(): void {
		this.watched();
	}
}
