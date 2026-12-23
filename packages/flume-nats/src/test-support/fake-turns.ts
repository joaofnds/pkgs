import { Clock } from "@joaofnds/flume";

export class FakeTurns implements Pick<Clock, "turnEnd"> {
	private turn = Promise.withResolvers<void>();

	turnEnd(): Promise<void> {
		return this.turn.promise;
	}

	end(): void {
		const { resolve } = this.turn;

		this.turn = Promise.withResolvers<void>();
		resolve();
	}
}
