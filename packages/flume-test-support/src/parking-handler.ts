import { EventHandler, PermanentFailure } from "@joaofnds/flume";

export class ParkingHandler implements EventHandler {
	async handle(): Promise<void> {
		throw new PermanentFailure("the order cannot be charged");
	}
}
