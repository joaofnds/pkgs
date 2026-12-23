import { type EventHandler } from "../index";

export class ThrowingHandler implements EventHandler {
	constructor(private readonly failure: Error) {}

	handle(): Promise<void> {
		throw this.failure;
	}
}
