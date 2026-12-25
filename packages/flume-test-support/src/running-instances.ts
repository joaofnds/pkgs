import { LedgerInstance } from "./ledger-instance";

export class RunningInstances {
	private readonly running = new Set<LedgerInstance>();

	async start(app: LedgerInstance): Promise<void> {
		await app.flume.start();
		this.running.add(app);
	}

	async stop(app: LedgerInstance): Promise<void> {
		this.running.delete(app);
		await app.flume.stop();
	}

	async stopAll(): Promise<void> {
		const stops = await Promise.allSettled(
			Array.from(this.running).map((app) => this.stop(app)),
		);
		const failures = stops.flatMap((stop) =>
			stop.status === "rejected" ? [stop.reason] : [],
		);

		if (failures.length > 0) {
			throw new AggregateError(failures, "instances failed to stop");
		}
	}
}
