import { TopologyEntryAddress } from "../ports/topology-store";
import { EntryReadFailure } from "./entry-read-failure";
import { FakeConnection } from "./fake-connection";
import { TopologyGuards } from "./fake-topology-store";
import { pendingUntil } from "./pending-until";

export class TopologyFaults implements TopologyGuards {
	private holding = false;
	private callError: unknown;
	private lengthReadError: unknown;
	private timeReadError: unknown;
	private entryReadFailure?: EntryReadFailure;

	constructor(private readonly connection: FakeConnection) {}

	hold(): void {
		this.holding = true;
	}

	failCallsWith(error: unknown): void {
		this.callError = error;
	}

	restoreCalls(): void {
		this.callError = undefined;
	}

	failLengthReadsWith(error: unknown): void {
		this.lengthReadError = error;
	}

	restoreLengthReads(): void {
		this.lengthReadError = undefined;
	}

	failTimeReadsWith(error: unknown): void {
		this.timeReadError = error;
	}

	restoreTimeReads(): void {
		this.timeReadError = undefined;
	}

	failEntryReads(failure: EntryReadFailure): void {
		this.entryReadFailure = failure;
	}

	restoreEntryReads(): void {
		this.entryReadFailure = undefined;
	}

	async entryRead(address: TopologyEntryAddress): Promise<void> {
		this.connection.requireReadable();

		if (this.entryReadFailure?.covers(address)) {
			throw this.entryReadFailure.error;
		}

		await this.call();
	}

	async lengthRead(): Promise<void> {
		this.connection.requireReadable();

		if (this.lengthReadError !== undefined) throw this.lengthReadError;

		await this.call();
	}

	async timeRead(): Promise<void> {
		if (this.timeReadError !== undefined) throw this.timeReadError;

		await this.read();
	}

	async read(): Promise<void> {
		this.connection.requireReadable();

		await this.call();
	}

	async write(): Promise<void> {
		this.connection.requireWritable();

		await this.call();
	}

	private async call(): Promise<void> {
		if (this.callError !== undefined) throw this.callError;

		if (this.holding) await pendingUntil(this.connection.untilClosed);
	}
}
