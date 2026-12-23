import { FakeProbe } from "../testing/fake-probe";

export class AnsweringProbe extends FakeProbe {
	constructor(private readonly answer: Promise<unknown>) {
		super();
	}

	override published(): Promise<unknown> {
		return this.answer;
	}
}
