import { SweepAlreadyStartedError } from "./sweep-already-started-error";

export class MaintenanceSweep {
	private inFlight?: Promise<void>;
	private skippedTicks = 0;
	private timer?: ReturnType<typeof setInterval>;

	constructor(
		private readonly sweep: () => Promise<void>,
		private readonly reportFailure: (error: unknown) => void,
		private readonly intervalMs: number,
	) {}

	get skipped(): number {
		return this.skippedTicks;
	}

	start(): void {
		if (this.timer !== undefined) throw new SweepAlreadyStartedError();

		this.timer = setInterval(() => this.run(), this.intervalMs);
	}

	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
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
