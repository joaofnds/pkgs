import { ConsumerLifetime } from "@joaofnds/flume";
import { BrokerClosedError } from "./broker-closed-error";
import { RedisCommandLane } from "./redis-command-lane";
import { RedisCommandRefused } from "./redis-command-refused";
import { RedisHandles } from "./redis-handles";

export class RedisConnection {
	private readonly controller = new AbortController();
	private readonly pending = new Set<Promise<unknown>>();

	constructor(
		readonly control: RedisCommandLane,
		readonly publisher: RedisCommandLane,
		readonly lifetime: ConsumerLifetime,
		private readonly maxOpening: number,
		readonly handles: RedisHandles,
	) {}

	get signal(): AbortSignal {
		return this.controller.signal;
	}

	/** Compound operations may finish only on the same registered command sockets. */
	pinWriters(): () => void {
		const control = this.control.registration.current(),
			publisher = this.publisher.registration.current();
		const check = () => {
			if (
				!control ||
				control !== this.control.registration.current() ||
				!publisher ||
				publisher !== this.publisher.registration.current()
			)
				throw new RedisCommandRefused(
					"Redis command socket changed or is unverified",
				);
		};
		check();
		return check;
	}

	track<T>(open: (signal: AbortSignal) => Promise<T>): Promise<T> {
		this.signal.throwIfAborted();
		if (this.pending.size >= this.maxOpening)
			throw new RedisCommandRefused("Redis connection setup limit reached");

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
