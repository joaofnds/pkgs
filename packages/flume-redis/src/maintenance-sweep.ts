import { SweepAlreadyStartedError } from "./sweep-already-started-error";
import { Timer } from "./timer";

export class MaintenanceSweep {
	private inFlight?: Promise<void>;
	private skippedTicks = 0;
	private cancelTicks?: () => void;

	constructor(
		private readonly sweep: () => Promise<void>,
		private readonly reportFailure: (error: unknown) => void,
		private readonly intervalMs: number,
		private readonly timer: Timer,
	) {}

	get skipped(): number {
		return this.skippedTicks;
	}

	start(): void {
		if (this.cancelTicks !== undefined) throw new SweepAlreadyStartedError();

		this.cancelTicks = this.timer.every(this.intervalMs, () => this.run());
	}

	async stop(): Promise<void> {
		this.cancelTicks?.();
		this.cancelTicks = undefined;
		await this.inFlight;
	}

	async run(): Promise<void> {
		if (this.inFlight) {
			this.skippedTicks += 1;
			return;
		}

		this.inFlight = Promise.resolve()
			.then(() => this.sweep())
			.catch((error) => this.reportFailure(error));
		try {
			await this.inFlight;
		} finally {
			this.inFlight = undefined;
		}
	}
}
