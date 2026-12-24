import {
	CancelTimer,
	Deadline,
	FlumeInstance,
	SweepPermissions,
	Topic,
} from "@joaofnds/flume";
import { claimKey } from "./key-claim";
import { RedisConnection } from "./redis-connection";
import { acknowledgedTrimKey } from "./redis-keys";
import { sweepPermissions } from "./sweep-permissions";
import { RemovedWithoutGroups, trimAcknowledged } from "./trim-acknowledged";

export const ACKNOWLEDGED_TRIM_PERIOD_MS = 1_000;

export interface AcknowledgedTrimOptions {
	readonly control: RedisConnection;
	readonly topic: Topic;
	readonly stream: string;
	readonly withoutGroups: RemovedWithoutGroups;
	readonly instance: FlumeInstance;
	readonly failed: (cause: unknown) => void;
}

export class AcknowledgedTrim {
	private rest: Deadline;
	private cancelTrailing?: CancelTimer;
	private runs: Promise<void> = Promise.resolve();
	private readonly stopping = new AbortController();
	private readonly permissions: SweepPermissions;

	private readonly control: RedisConnection;
	private readonly topic: Topic;
	private readonly stream: string;
	private readonly withoutGroups: RemovedWithoutGroups;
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
		this.rest = new Deadline(options.instance.clock, 0);
	}

	acknowledged(): void {
		if (this.stopping.signal.aborted || this.cancelTrailing !== undefined)
			return;

		if (this.rest.passed) {
			this.run();

			return;
		}

		this.cancelTrailing = this.rest.onExpiry(() => {
			this.cancelTrailing = undefined;
			this.run();
		});
	}

	async stop(): Promise<void> {
		this.stopping.abort();

		this.cancelTrailing?.();
		this.cancelTrailing = undefined;

		await this.runs;
	}

	private run(): void {
		this.rest = new Deadline(this.instance.clock, ACKNOWLEDGED_TRIM_PERIOD_MS);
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

	private async trim(): Promise<void> {
		const claim = await claimKey(this.control, {
			key: acknowledgedTrimKey(this.topic, this.stream),
			holder: this.instance.id,
			ttlMs: ACKNOWLEDGED_TRIM_PERIOD_MS,
		});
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
}
