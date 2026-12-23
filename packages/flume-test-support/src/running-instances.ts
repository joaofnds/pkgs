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
		for (const app of this.running) await this.stop(app);
	}
}
