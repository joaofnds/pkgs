import { ConsumerInfo } from "@nats-io/jetstream";
import { Msg, NatsConnection } from "@nats-io/transport-node";

import { StubJsonReply } from "./stub-json-reply";

interface ListingRequest {
	readonly offset: number;
}

export interface ListingChange {
	readonly before: number;
	readonly change: (names: string[]) => void;
}

export class FakeConsumerList implements Pick<NatsConnection, "request"> {
	readonly offsets: number[] = [];
	private readonly names: string[];
	private readonly pageSize: number;
	private readonly unanswered: ReadonlySet<string>;
	private readonly changes: readonly ListingChange[];

	constructor(options: {
		readonly names: readonly string[];
		readonly pageSize: number;
		readonly unanswered?: readonly string[];
		readonly changes?: readonly ListingChange[];
	}) {
		this.names = Array.from(options.names);
		this.pageSize = options.pageSize;
		this.unanswered = new Set(options.unanswered);
		this.changes = options.changes ?? [];
	}

	async request(_: string, payload?: string | Uint8Array): Promise<Msg> {
		const listing: ListingRequest = JSON.parse(String(payload));

		this.offsets.push(listing.offset);

		for (const { before, change } of this.changes) {
			if (before === this.offsets.length) change(this.names);
		}

		const page = this.names.slice(
			listing.offset,
			listing.offset + this.pageSize,
		);

		return new StubJsonReply({
			total: this.names.length,
			consumers: page
				.filter((name) => !this.unanswered.has(name))
				.map((name): Pick<ConsumerInfo, "name"> => ({ name })),
			missing: page.filter((name) => this.unanswered.has(name)),
		});
	}
}
