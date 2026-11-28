import { ConsumerLifetime } from "@joaofnds/flume";
import { BrokerClosedError } from "./broker-closed-error";
import { WriteClient } from "./clients";

export class RedisConnection {
	private readonly controller = new AbortController();
	private readonly pending = new Set<Promise<unknown>>();

	constructor(
		readonly writer: WriteClient,
		readonly lifetime: ConsumerLifetime,
	) {}

	get signal(): AbortSignal {
		return this.controller.signal;
	}

	track<T>(open: (signal: AbortSignal) => Promise<T>): Promise<T> {
		this.signal.throwIfAborted();
		const operation = open(this.signal);
		this.pending.add(operation);
		return operation.finally(() => this.pending.delete(operation));
	}

	revoke(): void {
		this.controller.abort(new BrokerClosedError());
	}

	async settled(): Promise<void> {
		await Promise.allSettled(this.pending);
	}
}
