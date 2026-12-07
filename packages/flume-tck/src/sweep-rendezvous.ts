import { Broker, RetentionSweep, TopicSweep } from "@joaofnds/flume";
import { Collector } from "./collector";
import { RetentionAlteredBroker } from "./retention-altered-broker";

/**
 * Holds each sweep of the instances it wraps until every one of them has
 * reached a sweep, then lets them run together, and records each round once
 * every sweep it released has ended. A sweep whose period passes while it
 * waits leaves without sweeping.
 */
export class SweepRendezvous {
	private waiting = Promise.withResolvers<number>();
	private arrived = 0;
	private released = 0;
	private readonly ended = new Map<number, number>();

	constructor(
		private readonly parties: number,
		readonly finished: Collector<number>,
	) {}

	/** How many rounds it has released. */
	get rounds(): number {
		return this.released;
	}

	broker(inner: Broker): Broker {
		return new RetentionAlteredBroker(inner, (retention) => ({
			sweep: (sweep) => this.meet(retention, sweep),
			gaps: (topic) => retention.gaps(topic),
			backlog: (topic) => retention.backlog(topic),
			lost: (subscription, resource) => retention.lost(subscription, resource),
			observePositions: (topic) => retention.observePositions(topic),
			deleteInstancePosition: (position) =>
				retention.deleteInstancePosition(position),
		}));
	}

	private async meet(
		retention: RetentionSweep,
		sweep: TopicSweep,
	): Promise<void> {
		const round = await this.arrive(sweep.signal);
		if (round === undefined) return;

		try {
			await retention.sweep(sweep);
		} finally {
			this.end(round);
		}
	}

	private arrive(signal: AbortSignal): Promise<number | undefined> {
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
				resolve(undefined);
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
		const ended = (this.ended.get(round) ?? 0) + 1;
		if (ended < this.parties) {
			this.ended.set(round, ended);
			return;
		}
		this.ended.delete(round);
		this.finished.add(round);
	}
}
