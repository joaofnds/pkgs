import { Clock } from "@joaofnds/flume";
import { InstancePosition, PositionObservation } from "@joaofnds/flume/adapter";

export interface PositionWatchOptions {
	readonly position: InstancePosition;
	readonly thresholdMs: number;
	readonly clock: Clock;
}

export class PositionWatch {
	private first?: { readonly connection: string; readonly atMs: number };
	private spanned = false;
	private acted = false;

	constructor(private readonly options: PositionWatchOptions) {}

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

		if (this.first?.connection !== observation.connection) {
			this.first = { connection: observation.connection, atMs };
		}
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
