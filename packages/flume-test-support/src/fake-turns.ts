import { Clock } from "@joaofnds/flume";

export class FakeTurns implements Pick<Clock, "turnEnd"> {
	private turn = Promise.withResolvers<void>();

	turnEnd(): Promise<void> {
		return this.turn.promise;
	}

	end(): void {
		const turn = this.turn;

		this.turn = Promise.withResolvers<void>();
		turn.resolve();
	}
}
