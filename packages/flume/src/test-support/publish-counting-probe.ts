import { FakeBroker } from "../testing/fake-broker";
import { FakeProbe } from "../testing/fake-probe";

export class PublishCountingProbe extends FakeProbe {
	readonly heldByTheBroker: number[] = [];

	constructor(private readonly broker: FakeBroker) {
		super();
	}

	override published(topic: { readonly name: string }): void {
		super.published(topic);
		this.heldByTheBroker.push(this.broker.published.length);
	}
}
