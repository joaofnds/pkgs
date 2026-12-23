import { type EventHandler } from "../index";

export class RejectingHandler implements EventHandler {
	constructor(private readonly failure: Error) {}

	async handle(): Promise<void> {
		throw this.failure;
	}
}
