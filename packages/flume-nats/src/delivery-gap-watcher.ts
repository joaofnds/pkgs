import { NatsDeliveryGap } from "./broker-probe";
import { retryableInspection } from "./nats-failure-reason";

export const DELIVERY_GAP_READ_ATTEMPTS = 5;

export interface DeliveryGapWatcherOptions {
	readonly stream: string;
	readonly durable: string;
	readonly delivered: number;
	readonly attempts: number;
	readonly floor: (signal: AbortSignal) => Promise<number>;
	readonly pause: (signal: AbortSignal) => Promise<void>;
	readonly report: (gap: NatsDeliveryGap) => void;
}

interface Window {
	readonly after: number;
	readonly through: number;
	readonly waits: number;
}

export class DeliveryGapWatcher {
	private last: number;
	private waits = 0;
	private ended = false;
	private readonly windows: Window[] = [];
	private checking: Promise<void> = Promise.resolve();
	private stopping?: Promise<void>;
	private readonly waiting = new AbortController();
	private readonly reading = new AbortController();

	constructor(private readonly options: DeliveryGapWatcherOptions) {
		this.last = options.delivered;
	}

	observe(sequence: number): Promise<void> {
		if (this.ended || sequence <= this.last) return this.checking;

		const after = this.last;
		this.last = sequence;
		if (sequence === after + 1) return this.checking;

		this.windows.push({ after, through: sequence, waits: this.waits });
		this.checking = this.checking.then(() => this.check());
		return this.checking;
	}

	stop(): Promise<void> {
		this.stopping ??= this.finish();
		return this.stopping;
	}

	end(): void {
		this.ended = true;
		this.waiting.abort();
		this.reading.abort();
	}

	private async finish(): Promise<void> {
		this.ended = true;
		this.waiting.abort();
		await this.checking;
		if (this.reading.signal.aborted) return;

		const floor = await this.readFloor(1);
		if (floor === "unknown" || floor <= this.last + 1) return;

		this.report({ after: this.last, through: floor }, floor - this.last - 1);
	}

	private async check(): Promise<void> {
		const windows = this.windows.splice(0);
		if (windows.length === 0) return;

		const floor = await this.readFloor(this.options.attempts);
		for (const window of windows) {
			if (floor === "unknown") {
				this.report(window, "unknown");
				continue;
			}
			const missed = Math.min(window.through, floor) - window.after - 1;
			if (missed <= 0) continue;

			// After a wait the count can include an event lost in transit, then redelivered, acknowledged and purged.
			this.report(window, window.waits === this.waits ? missed : "unknown");
		}
	}

	private async readFloor(attempts: number): Promise<number | "unknown"> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.options.floor(this.reading.signal);
			} catch (cause) {
				if (attempt >= attempts || !retryableInspection(cause))
					return "unknown";
			}
			try {
				await this.options.pause(this.waiting.signal);
			} catch {
				return "unknown";
			}
			this.waits++;
		}
	}

	private report(
		window: Pick<Window, "after" | "through">,
		missed: number | "unknown",
	): void {
		this.options.report({
			stream: this.options.stream,
			durable: this.options.durable,
			after: window.after,
			through: window.through,
			missed,
		});
	}
}
