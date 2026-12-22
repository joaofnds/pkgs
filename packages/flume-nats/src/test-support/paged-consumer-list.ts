import { ConsumerInfo } from "@nats-io/jetstream";
import { Msg, NatsConnection } from "@nats-io/transport-node";

export interface ListingChange {
	/** The request before which the change lands, the first being 1. */
	readonly before: number;
	readonly change: (names: string[]) => void;
}

/** A server that lists a stream's consumers by name, a page at a time, while consumers come and go between the pages. */
export class PagedConsumerList implements Pick<NatsConnection, "request"> {
	readonly offsets: number[] = [];
	private readonly names: string[];
	private readonly pageSize: number;
	private readonly unanswered: ReadonlySet<string>;
	private readonly changes: readonly ListingChange[];

	constructor(options: {
		readonly names: readonly string[];
		readonly pageSize: number;
		/** The consumers whose own server does not answer the listing. */
		readonly unanswered?: readonly string[];
		readonly changes?: readonly ListingChange[];
	}) {
		this.names = [...options.names];
		this.pageSize = options.pageSize;
		this.unanswered = new Set(options.unanswered);
		this.changes = options.changes ?? [];
	}

	async request(_: string, payload?: string | Uint8Array): Promise<Msg> {
		const { offset } = JSON.parse(String(payload));
		this.offsets.push(offset);
		for (const { before, change } of this.changes)
			if (before === this.offsets.length) change(this.names);

		const page = this.names.slice(offset, offset + this.pageSize);
		return replyOf({
			total: this.names.length,
			consumers: page
				.filter((name) => !this.unanswered.has(name))
				.map((name): Pick<ConsumerInfo, "name"> => ({ name })),
			missing: page.filter((name) => this.unanswered.has(name)),
		});
	}
}

/** The one part of a reply the adapter reads. */
export function replyOf(body: unknown): Msg {
	return { json: () => body } as unknown as Msg;
}
