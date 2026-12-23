import { StoredEntry, TopologyEntryAddress } from "../ports/topology-store";
import { FakeTopologyStore } from "../testing/fake-topology-store";

export class GatedTopologyStore extends FakeTopologyStore {
	private gate?: PromiseWithResolvers<void>;
	private failure?: unknown;
	private clockFailure?: unknown;

	hold(): void {
		this.gate = Promise.withResolvers<void>();
	}

	release(): void {
		this.gate?.resolve();
	}

	failNextRead(error: unknown): void {
		this.failure = error;
	}

	failNextServerTime(error: unknown): void {
		this.clockFailure = error;
	}

	async serverTime(): Promise<number> {
		const failure = this.clockFailure;

		this.clockFailure = undefined;
		if (failure !== undefined) throw failure;

		return super.serverTime();
	}

	async readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		await this.gate?.promise;

		const failure = this.failure;

		this.failure = undefined;
		if (failure !== undefined) throw failure;

		return super.readEntry(address);
	}
}
