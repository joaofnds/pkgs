import { EventHandler, PermanentFailure } from "@joaofnds/flume";

export class DecliningHandler implements EventHandler {
	async handle(): Promise<void> {
		throw new PermanentFailure("no such card");
	}
}
