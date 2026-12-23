import {
	CancelTimer,
	FlumeInstance,
	SweepPermissions,
	Topic,
} from "@joaofnds/flume";
import { RedisConnection } from "./redis-connection";
import { acknowledgedTrimKey } from "./redis-keys";
import { isErrorCode } from "./reply-codes";
import { sweepPermissions } from "./sweep-permissions";
import { trimAcknowledged } from "./trim-acknowledged";

export const ACKNOWLEDGED_TRIM_PERIOD_MS = 1_000;

export interface AcknowledgedTrimOptions {
	readonly control: RedisConnection;
	readonly topic: Topic;
	readonly stream: string;
	readonly withoutGroups: "everything" | "nothing";
	readonly instance: FlumeInstance;
	readonly failed: (cause: unknown) => void;
}

export class AcknowledgedTrim {
	private lastRunAtMs?: number;
	private trailing?: CancelTimer;
	private runs: Promise<void> = Promise.resolve();
	private readonly stopping = new AbortController();
	private readonly permissions: SweepPermissions;

	private readonly control: RedisConnection;
	private readonly topic: Topic;
	private readonly stream: string;
	private readonly withoutGroups: "everything" | "nothing";
	private readonly instance: FlumeInstance;
	private readonly failed: (cause: unknown) => void;

	constructor(options: AcknowledgedTrimOptions) {
		this.control = options.control;
		this.topic = options.topic;
		this.stream = options.stream;
		this.withoutGroups = options.withoutGroups;
		this.instance = options.instance;
		this.failed = options.failed;
		this.permissions = sweepPermissions(options.instance.clock);
	}

	acknowledged(): void {
		if (this.stopping.signal.aborted || this.trailing !== undefined) return;

		const sinceMs =
			this.lastRunAtMs === undefined
				? ACKNOWLEDGED_TRIM_PERIOD_MS
				: this.instance.clock.monotonicNow() - this.lastRunAtMs;
		if (sinceMs >= ACKNOWLEDGED_TRIM_PERIOD_MS) {
			this.run();

			return;
		}

		this.trailing = this.instance.clock.after(
			ACKNOWLEDGED_TRIM_PERIOD_MS - sinceMs,
			() => {
				this.trailing = undefined;
				this.run();
			},
		);
	}

	async stop(): Promise<void> {
		this.stopping.abort();
		this.trailing?.();
		this.trailing = undefined;
		await this.runs;
	}

	private run(): void {
		this.lastRunAtMs = this.instance.clock.monotonicNow();
		this.runs = this.runs
			.then(() => this.trimPermitted())
			.catch((cause) => this.failed(cause));
	}

	private async trimPermitted(): Promise<void> {
		await this.permissions.attempt(this.topic, (steps) =>
			steps.run(`remove acknowledged messages from ${this.stream}`, () =>
				this.trim(),
			),
		);
	}

	/**
	 * A held key counts as an acknowledgement after the last run, since its
	 * holder may have read its bound before this instance's acknowledgements.
	 * At maxmemory the server refuses the key, and the trim runs without it,
	 * since freeing memory is what the server then needs.
	 */
	private async trim(): Promise<void> {
		const claim = await this.claim();
		if (claim === "held") {
			this.acknowledged();

			return;
		}

		await trimAcknowledged(
			this.control,
			this.stream,
			this.withoutGroups,
			this.stopping.signal,
		);
	}

	private async claim(): Promise<"claimed" | "held" | "unclaimed"> {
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
			if (isErrorCode(cause, "OOM")) return "unclaimed";

			throw cause;
		}
	}
}
