import { TopologyEntryAddress } from "../ports/topology-store";
import { EntryReadFailure } from "./entry-read-failure";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeConnection } from "./fake-connection";
import { TopologyGuards } from "./fake-topology-store";
import { pendingUntil } from "./pending-until";

/** What a test makes of a fake broker's topology calls: held until the broker closes, or failed. */
export class TopologyFaults implements TopologyGuards {
	private holding = false;
	private callError: unknown;
	private lengthReadError: unknown;
	private entryReadFailure?: EntryReadFailure;

	constructor(
		private readonly instanceId: string,
		private readonly connection: FakeConnection,
	) {}

	hold(): void {
		this.holding = true;
	}

	failCallsWith(error: unknown): void {
		this.callError = error;
	}

	failLengthReadsWith(error: unknown): void {
		this.lengthReadError = error;
	}

	failEntryReads(failure: EntryReadFailure): void {
		this.entryReadFailure = failure;
	}

	restoreEntryReads(): void {
		this.entryReadFailure = undefined;
	}

	async entryRead(address: TopologyEntryAddress): Promise<void> {
		this.connection.requireReadable();
		if (this.entryReadFailure?.covers(address))
			throw this.entryReadFailure.error;

		await this.call();
	}

	async lengthRead(): Promise<void> {
		this.connection.requireReadable();
		if (this.lengthReadError !== undefined) throw this.lengthReadError;

		await this.call();
	}

	async everyOtherCall(): Promise<void> {
		if (!this.connection.connected)
			throw new FakeBrokerMisuseError(
				"declared-while-disconnected",
				this.instanceId,
			);

		await this.call();
	}

	private async call(): Promise<void> {
		if (this.callError !== undefined) throw this.callError;

		if (this.holding) await pendingUntil(this.connection.untilClosed);
	}
}
