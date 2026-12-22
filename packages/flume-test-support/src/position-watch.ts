import { Clock, InstancePosition, PositionObservation } from "@joaofnds/flume";

export interface PositionWatchOptions {
	readonly position: InstancePosition;
	/** How long a position must go without activity before an instance deletes it as dead. */
	readonly thresholdMs: number;
	readonly clock: Clock;
}

/** Tells when an instance has had what it takes to delete another's broadcast position: two observations of it on one connection, the threshold apart, and the time to act on them. */
export class PositionWatch {
	private first?: { readonly connection: string; readonly atMs: number };
	private spanned = false;
	private acted = false;

	constructor(private readonly options: PositionWatchOptions) {}

	/** Whether the instance has begun another observation after the two, which it does only once each deletion they led to is over. */
	get judged(): boolean {
		return this.acted;
	}

	async observe(
		read: () => Promise<PositionObservation>,
	): Promise<PositionObservation> {
		const atMs = this.options.clock.monotonicNow();
		this.acted = this.spanned;
		const observation = await read();
		this.sighted(observation, atMs);
		return observation;
	}

	private sighted(observation: PositionObservation, atMs: number): void {
		if (!this.isIn(observation)) {
			this.first = undefined;
			return;
		}

		const { connection } = observation;
		if (this.first?.connection !== connection)
			this.first = { connection, atMs };
		if (atMs - this.first.atMs >= this.options.thresholdMs) this.spanned = true;
	}

	private isIn({ positions }: PositionObservation): boolean {
		const { subscription, instanceId } = this.options.position;
		return positions.some(
			(observed) =>
				observed.instanceId === instanceId &&
				observed.subscription.key() === subscription.key(),
		);
	}
}
