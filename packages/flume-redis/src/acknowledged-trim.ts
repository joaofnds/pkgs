import { CancelTimer, FlumeInstance, Topic } from "@joaofnds/flume";
import { isErrorCode, RedisConnection } from "./redis-connection";
import { acknowledgedTrimKey } from "./redis-keys";
import { trimAcknowledged } from "./trim-acknowledged";

export const ACKNOWLEDGED_TRIM_PERIOD_MS = 1_000;

/**
 * Removes the prefix of a stream every group of it has acknowledged, at most
 * once a second per stream across every instance, and once more at the end
 * of a second in which an acknowledgement arrived after the last run or
 * another instance held the stream's trim key.
 */
export class AcknowledgedTrim {
	private lastRunAtMs?: number;
	private trailing?: CancelTimer;
	private runs: Promise<void> = Promise.resolve();
	private stopped = false;

	constructor(
		private readonly control: RedisConnection,
		private readonly topic: Topic,
		private readonly stream: string,
		private readonly withoutGroups: "everything" | "nothing",
		private readonly instance: FlumeInstance,
		private readonly failed: (cause: unknown) => void,
	) {}

	acknowledged(): void {
		if (this.stopped || this.trailing !== undefined) return;

		const sinceMs =
			this.lastRunAtMs === undefined
				? ACKNOWLEDGED_TRIM_PERIOD_MS
				: this.instance.clock.monotonicNow() - this.lastRunAtMs;
		if (sinceMs >= ACKNOWLEDGED_TRIM_PERIOD_MS) {
			this.run();
			return;
		}

		this.trailing = this.instance.clock.after(
			Math.ceil(ACKNOWLEDGED_TRIM_PERIOD_MS - sinceMs),
			() => {
				this.trailing = undefined;
				this.run();
			},
		);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.trailing?.();
		this.trailing = undefined;
		await this.runs;
	}

	private run(): void {
		this.lastRunAtMs = this.instance.clock.monotonicNow();
		this.runs = this.runs
			.then(() => this.trim())
			.catch((cause) => this.failed(cause));
	}

	/** A held key counts as an acknowledgement after the last run, since its holder may have read its bound before this instance's acknowledgements. */
	private async trim(): Promise<void> {
		const claim = await this.claim();
		if (claim === "held") this.acknowledged();
		if (claim !== "claimed") return;

		await trimAcknowledged(this.control, this.stream, this.withoutGroups);
	}

	private async claim(): Promise<"claimed" | "held" | "refused"> {
		try {
			const reply = await this.control.set(
				acknowledgedTrimKey(this.topic, this.stream),
				this.instance.id,
				{
					condition: "NX",
					expiration: { type: "PX", value: ACKNOWLEDGED_TRIM_PERIOD_MS },
				},
			);
			return reply === null ? "held" : "claimed";
		} catch (cause) {
			if (isErrorCode(cause, "OOM")) return "refused";

			throw cause;
		}
	}
}
