import { Broker, RetentionSweep, TopicSweep } from "@joaofnds/flume/adapter";

import { AlteredSweep } from "./altered-sweep";
import { Collector } from "./collector";
import { RetentionAlteredBroker } from "./retention-altered-broker";

type Arrival = number | "left";

export class SweepRendezvous {
	private waiting = Promise.withResolvers<number>();
	private arrived = 0;
	private released = 0;
	private readonly ended = new Map<number, number>();

	constructor(
		private readonly parties: number,
		readonly finished: Collector<number>,
	) {}

	get rounds(): number {
		return this.released;
	}

	broker(inner: Broker): Broker {
		return new RetentionAlteredBroker(
			inner,
			(retention) =>
				new AlteredSweep(retention, (wrapped, sweep) =>
					this.meet(wrapped, sweep),
				),
		);
	}

	private async meet(
		retention: RetentionSweep,
		sweep: TopicSweep,
	): Promise<void> {
		const round = await this.arrive(sweep.signal);
		if (round === "left") return;

		try {
			await retention.sweep(sweep);
		} finally {
			this.end(round);
		}
	}

	private arrive(signal: AbortSignal): Promise<Arrival> {
		const waiting = this.waiting;

		this.arrived += 1;
		if (this.arrived === this.parties) {
			this.released += 1;
			this.arrived = 0;
			this.waiting = Promise.withResolvers<number>();
			waiting.resolve(this.released);

			return waiting.promise;
		}

		return new Promise((resolve) => {
			const leave = () => {
				if (this.waiting !== waiting) return;

				this.arrived -= 1;
				resolve("left");
			};

			signal.addEventListener("abort", leave, { once: true });
			if (signal.aborted) leave();
			void waiting.promise.then((round) => {
				signal.removeEventListener("abort", leave);
				resolve(round);
			});
		});
	}

	private end(round: number): void {
		const ended = this.endedIn(round) + 1;
		if (ended < this.parties) {
			this.ended.set(round, ended);
			return;
		}

		this.ended.delete(round);
		this.finished.add(round);
	}

	private endedIn(round: number): number {
		const ended = this.ended.get(round);
		if (ended === undefined) return 0;

		return ended;
	}
}
