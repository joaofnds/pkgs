import { untilAborted } from "../mechanism/until-aborted";
import { TopologyEntryAddress } from "../ports/topology-store";
import { EntryReadFailure } from "./entry-read-failure";
import { FakeConnection } from "./fake-connection";
import { TopologyGuards } from "./fake-topology-store";
import { Injected } from "./injected";
import { InjectedError } from "./injected-error";
import { InjectedHold } from "./injected-hold";

export class TopologyFaults implements TopologyGuards {
	readonly hold = new InjectedHold();
	readonly calls = new InjectedError();
	readonly lengthReads = new InjectedError();
	readonly timeReads = new InjectedError();
	readonly entryReads = new Injected<EntryReadFailure>();

	constructor(private readonly connection: FakeConnection) {}

	async entryRead(address: TopologyEntryAddress): Promise<void> {
		this.connection.requireReadable();

		const failure = this.entryReads.maybeValue();
		if (failure?.covers(address)) throw failure.error;

		await this.call();
	}

	async lengthRead(): Promise<void> {
		this.connection.requireReadable();
		this.lengthReads.throwIfInjected();
		await this.call();
	}

	async timeRead(): Promise<void> {
		this.timeReads.throwIfInjected();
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
		this.calls.throwIfInjected();
		await untilAborted(this.hold.untilReleased(), this.connection.untilClosed);
	}
}
