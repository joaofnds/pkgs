import { Bytes, TopologyEntry, TopologyEntryAddress } from "@joaofnds/flume";
import { ContractViolationError } from "../contract-violation-error";
import {
	changedRecordEntry,
	EntryChange,
	PresentRecordEntry,
	RecordEntry,
	readPresentRecordEntry,
	readRecordEntry,
} from "../record-entry";
import { CaseNames, SubscriptionOptions } from "./case-names";
import { DirectBrokers } from "./direct-brokers";

export class RecordEntries {
	constructor(
		private readonly direct: DirectBrokers,
		private readonly names: CaseNames,
	) {}

	async topic(): Promise<RecordEntry> {
		return this.entry(this.names.topicEntry);
	}

	async topicAnd(
		name: string,
		options?: Pick<SubscriptionOptions, "namespace">,
	): Promise<readonly RecordEntry[]> {
		return [
			await this.topic(),
			await this.entry(this.names.subscriptionEntry(name, options)),
		];
	}

	async presentTopic(): Promise<PresentRecordEntry> {
		return readPresentRecordEntry(
			await this.presentBytes(this.names.topicEntry),
		);
	}

	async storedText(name: string): Promise<readonly string[]> {
		const broker = await this.direct.broker();
		const addresses = [
			this.names.topicEntry,
			this.names.subscriptionEntry(name),
		];

		const stored = await Promise.all(
			addresses.map((address) => broker.topology.readEntry(address)),
		);

		return stored.map((entry) =>
			entry.kind === "absent"
				? "absent"
				: new TextDecoder().decode(entry.bytes),
		);
	}

	rewriteTopic(change: EntryChange): Promise<void> {
		return this.rewrite(this.names.topicEntry, (stored) =>
			changedRecordEntry(stored, change),
		);
	}

	rewriteSubscription(name: string, change: EntryChange): Promise<void> {
		return this.rewrite(this.names.subscriptionEntry(name), (stored) =>
			changedRecordEntry(stored, change),
		);
	}

	tombstoneTopic(): Promise<void> {
		return this.tombstone(this.names.topicEntry);
	}

	tombstoneSubscription(name: string): Promise<void> {
		return this.tombstone(this.names.subscriptionEntry(name));
	}

	async replaceTopicConcurrently(writers: number): Promise<number> {
		const read = await this.presentBytes(this.names.topicEntry);

		const replaced = await this.direct.withEach(writers, (brokers) =>
			Promise.all(
				brokers.map((writer, index) =>
					writer.topology.replaceEntry(this.names.topicEntry, {
						current: read,
						next: new TextEncoder().encode(`writer-${index}`),
					}),
				),
			),
		);

		return replaced.filter(Boolean).length;
	}

	private tombstone(address: TopologyEntryAddress): Promise<void> {
		return this.rewrite(address, (stored) =>
			TopologyEntry.decode(stored, address.kind).retire().encode(),
		);
	}

	private async rewrite(
		address: TopologyEntryAddress,
		rewritten: (stored: Bytes) => Bytes,
	): Promise<void> {
		const broker = await this.direct.broker();
		const stored = await this.presentBytes(address);

		const replaced = await broker.topology.replaceEntry(address, {
			current: stored,
			next: rewritten(stored),
		});
		if (!replaced)
			throw new ContractViolationError({
				claim: "an entry written over the entry just read replaces it",
				actual: replaced,
				expected: true,
			});
	}

	private async entry(address: TopologyEntryAddress): Promise<RecordEntry> {
		const broker = await this.direct.broker();
		return readRecordEntry(await broker.topology.readEntry(address));
	}

	private async presentBytes(address: TopologyEntryAddress): Promise<Bytes> {
		const broker = await this.direct.broker();
		const stored = await broker.topology.readEntry(address);
		if (stored.kind === "absent")
			throw new ContractViolationError({
				claim: "the declared resource has a record entry",
				actual: stored,
				expected: "a present entry",
			});

		return stored.bytes;
	}
}
