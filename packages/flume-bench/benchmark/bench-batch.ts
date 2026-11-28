import type { DeliveredMessage, RunningConsumer } from "@joaofnds/flume";

const ID_LENGTH = 44; // UUID plus an eight-digit hexadecimal sequence.
const JSON_QUOTES = 2;

export class BenchBatch {
	private readonly id = crypto.randomUUID();
	private readonly pending = new Map<
		string,
		{ sent: number; latency?: number }
	>();
	private issued = 0;
	private readonly completion = Promise.withResolvers<void>();
	private confirmed = 0;
	readonly latencies: number[] = [];

	constructor(
		private readonly count: number,
		readonly collect: boolean,
	) {
		void this.completion.promise.catch(() => {});
	}

	submit(size: number): string {
		if (size < ID_LENGTH + JSON_QUOTES || this.issued >= this.count)
			throw new Error("invalid benchmark submission");
		const id = this.id + this.issued.toString(16).padStart(8, "0");
		this.issued++;
		this.pending.set(id, { sent: this.collect ? performance.now() : 0 });
		return id.padEnd(size - JSON_QUOTES, "x");
	}

	received(payload: string): void {
		if (!this.collect) return;
		const entry = this.pending.get(payload.slice(0, ID_LENGTH));
		if (entry && entry.latency === undefined)
			entry.latency = performance.now() - entry.sent;
	}

	confirm(payload: string): void {
		const id = payload.slice(0, ID_LENGTH);
		const entry = this.pending.get(id);
		if (!entry) return;
		this.pending.delete(id);
		if (entry.latency !== undefined) this.latencies.push(entry.latency);
		if (++this.confirmed === this.count) this.completion.resolve();
	}

	fail(cause: unknown): void {
		this.completion.reject(cause);
	}

	async deliver(message: DeliveredMessage): Promise<void> {
		try {
			const bytes = message.body;
			// All three systems submit the same JSON string. Only its prefix
			// carries identity; the remaining bytes pad the measured payload.
			const id = Buffer.from(
				bytes.buffer,
				bytes.byteOffset,
				bytes.byteLength,
			).toString("ascii", 1, 1 + ID_LENGTH);
			this.received(id);
			await message.ack();
			this.confirm(id);
		} catch (cause) {
			this.fail(cause);
			throw cause;
		}
	}

	async run(
		width: number,
		send: (count: number) => Promise<void>,
		reader?: RunningConsumer,
	): Promise<void> {
		const unobserve = reader?.lifetime.observeTerminal((outcome) =>
			this.fail(
				new Error(`benchmark consumer ended: ${outcome.status}`, {
					cause: outcome,
				}),
			),
		);
		const deadline = Promise.withResolvers<never>();
		const timer = setTimeout(
			() =>
				deadline.reject(
					new Error(
						`benchmark batch timed out with ${this.confirmed}/${this.count} confirmations`,
					),
				),
			60_000,
		);
		let active = true;
		const publish = async () => {
			for (let start = 0; active && start < this.count; start += width) {
				await send(Math.min(width, this.count - start));
			}
		};
		try {
			await Promise.race([
				Promise.all([publish(), this.completion.promise]),
				deadline.promise,
			]);
		} finally {
			active = false;
			clearTimeout(timer);
			unobserve?.();
		}
	}
}
