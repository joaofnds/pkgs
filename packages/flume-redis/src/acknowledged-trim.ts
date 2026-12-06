import { CancelTimer, FlumeInstance, Topic } from "@joaofnds/flume";
import { isErrorCode, RedisConnection } from "./redis-connection";
import { acknowledgedTrimKey } from "./redis-keys";
import { StreamId } from "./stream-id";

export const ACKNOWLEDGED_TRIM_PERIOD_MS = 1_000;
const TRIM_STEP = 10_000;

/**
 * Removes the prefix of a stream every group of it has acknowledged, at most
 * once a second per stream across every instance, and once more at the end
 * of a second in which an acknowledgement arrived after the last run.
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

	private async trim(): Promise<void> {
		if (!(await this.claimed())) return;

		const bound = await this.bound();
		if (bound === undefined) return;

		const id = bound.toString();
		while (
			(await this.control.xTrim(this.stream, "MINID", id, {
				strategyModifier: "~",
				LIMIT: TRIM_STEP,
			})) > 0
		);
		await this.control.xTrim(this.stream, "MINID", id);
	}

	private async claimed(): Promise<boolean> {
		try {
			const reply = await this.control.set(
				acknowledgedTrimKey(this.topic, this.stream),
				this.instance.id,
				{
					condition: "NX",
					expiration: { type: "PX", value: ACKNOWLEDGED_TRIM_PERIOD_MS },
				},
			);
			return reply !== null;
		} catch (cause) {
			if (isErrorCode(cause, "OOM")) return false;

			throw cause;
		}
	}

	private async bound(): Promise<StreamId | undefined> {
		const groups = await this.control.xInfoGroups(this.stream);
		if (groups.length === 0) {
			if (this.withoutGroups === "nothing") return undefined;

			const info = await this.control.xInfoStream(this.stream);
			return StreamId.parse(String(info["last-generated-id"])).next();
		}

		let least: StreamId | undefined;
		for (const group of groups) {
			const delivered = StreamId.parse(String(group["last-delivered-id"]));
			const pending =
				group.pending > 0
					? (await this.control.xPending(this.stream, String(group.name)))
							.firstId
					: null;
			const bound =
				pending === null ? delivered.next() : StreamId.parse(String(pending));
			if (least === undefined || bound.isBefore(least)) least = bound;
		}
		return least;
	}
}
