// Benchmark system adapters: a uniform interface over Flume and BullMQ so the
// matrix runner treats them identically. Each system owns its own connections,
// runs a persistent consumer set up once (not timed), and exposes runBatch() —
// publish `count` messages and resolve when all are processed.

import {
	DeliveryMode,
	type Publisher,
	RetryPolicy,
	type RunningConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import {
	NatsStreamsBroker,
	streamFor as natsStream,
	subjectFor,
} from "@joaofnds/flume-nats";
import {
	RedisStreamsBroker,
	streamFor as redisStream,
} from "@joaofnds/flume-redis";
import { jetstreamManager } from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/nats-core";
import { connect } from "@nats-io/transport-node";
import { Worker as BullWorker, Job, Queue } from "bullmq";
import { createClient } from "redis";
import { BenchBatch } from "./bench-batch";

export interface Variant {
	readonly count: number;
	readonly payload: number;
	readonly concurrency: number;
	readonly mode: "competing" | "broadcast";
}

export interface BenchSystem {
	readonly name: string;
	setup(variant: Variant): Promise<void>;
	// Publish variant.count messages and resolve once all are processed. When
	// collectLatency is true, record the dispatch-to-receipt delay once per submission.
	runBatch(collectLatency: boolean): Promise<void>;
	prune?(): Promise<void>;
	takeLatencies(): number[];
	teardown(): Promise<void>;
}

// Mitata accepts a manual sample duration in nanoseconds. Bound retained
// broker data between samples, outside the reported duration.
export async function timedBatch(
	system: Pick<BenchSystem, "runBatch" | "prune">,
	now: () => number = () => performance.now(),
): Promise<number> {
	const start = now();
	await system.runBatch(false);
	const durationNs = (now() - start) * 1e6;
	await system.prune?.();
	return durationNs;
}

const HOUR = 3_600_000;

function publishBatch(
	batch: BenchBatch,
	broker: Publisher,
	topic: Topic,
	payloadBytes: number,
	concurrency: number,
	reader?: RunningConsumer,
): Promise<void> {
	return batch.run(
		concurrency,
		async (size) => {
			await Promise.all(
				Array.from({ length: size }, () =>
					broker.publish(
						topic,
						Buffer.from(JSON.stringify(batch.submit(payloadBytes))),
					),
				),
			);
		},
		reader,
	);
}

let topicSeq = 0;

export class FlumeSystem implements BenchSystem {
	readonly name = "flume";
	private broker!: RedisStreamsBroker;
	private trimmer!: ReturnType<typeof createClient>;
	private topic!: Topic;
	private variant!: Variant;
	private batch?: BenchBatch;
	private reader?: RunningConsumer;

	constructor(private readonly url: string) {}

	async setup(variant: Variant): Promise<void> {
		this.variant = variant;
		this.broker = new RedisStreamsBroker({
			redis: { url: this.url },
			readTimeout: 50,
			readCount: variant.concurrency,
			// Background loops parked far beyond the run so they never add Redis
			// commands or steal CPU mid-measurement.
			reclaim: {
				interval: HOUR,
				minIdleTime: HOUR,
				throughputThreshold: 1e9,
			},
			broadcast: { heartbeatInterval: HOUR, heartbeatTtl: 2 * HOUR },
			reaper: { interval: HOUR, trim: false },
		});
		await this.broker.connect();
		this.trimmer = createClient({ url: this.url });
		await this.trimmer.connect();
		this.topic = new Topic(`bench.flume.${topicSeq++}`);
		const sub = new Subscription({
			topic: this.topic,
			name: "b",
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery:
				variant.mode === "broadcast"
					? DeliveryMode.Broadcast
					: DeliveryMode.Competing,
			startFrom: "new",
		});
		this.reader = await this.broker.consume(sub, async (msg) => {
			if (!this.batch) throw new Error("delivery outside a benchmark batch");
			await this.batch.deliver(msg);
		});
	}

	async runBatch(collectLatency: boolean): Promise<void> {
		const { count, concurrency } = this.variant;
		this.batch = new BenchBatch(count, collectLatency);
		await publishBatch(
			this.batch,
			this.broker,
			this.topic,
			this.variant.payload,
			concurrency,
			this.reader,
		);
	}

	async prune(): Promise<void> {
		// Bound the stream: acked entries stay in it until trimmed, so without
		// this, warmup+samples pile GBs onto one stream across mitata iterations.
		// Bench hygiene (one approx-trim per batch), not Flume's production behavior.
		await this.trimmer.sendCommand([
			"XTRIM",
			redisStream(this.topic),
			"MAXLEN",
			"~",
			"1000",
		]);
	}

	takeLatencies(): number[] {
		return this.batch?.latencies ?? [];
	}

	async teardown(): Promise<void> {
		try {
			await this.broker?.close();
		} finally {
			if (this.trimmer?.isOpen) await this.trimmer.close();
		}
	}
}

export class BullSystem implements BenchSystem {
	readonly name = "bullmq";
	private queue!: Queue<string>;
	private worker!: BullWorker<string>;
	private variant!: Variant;
	private batch?: BenchBatch;
	private failure?: Error;

	constructor(private readonly connection: { host: string; port: number }) {}

	async setup(variant: Variant): Promise<void> {
		this.variant = variant;
		this.queue = new Queue("bench.bullmq", {
			connection: this.connection,
			defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
		});
		await this.queue.obliterate({ force: true });
		this.worker = new BullWorker(
			"bench.bullmq",
			async (job: Job<string>) => {
				this.batch?.received(job.data);
			},
			{ connection: this.connection, concurrency: variant.concurrency },
		);
		this.worker.on("completed", (job) => this.batch?.confirm(job.data));
		const failed = (error: Error) => {
			this.failure = error;
			this.batch?.fail(error);
		};
		this.worker.on("error", failed);
		this.worker.on("failed", (_job, error) => failed(error));
		await this.worker.waitUntilReady();
	}

	async runBatch(collectLatency: boolean): Promise<void> {
		if (this.failure) throw this.failure;
		const batch = new BenchBatch(this.variant.count, collectLatency);
		this.batch = batch;
		await batch.run(this.variant.concurrency, async (size) => {
			await this.queue.addBulk(
				Array.from({ length: size }, () => ({
					name: "job",
					data: batch.submit(this.variant.payload),
				})),
			);
		});
	}

	takeLatencies(): number[] {
		return this.batch?.latencies ?? [];
	}

	async teardown(): Promise<void> {
		try {
			await this.worker?.close();
		} finally {
			if (this.queue) {
				try {
					await this.queue.obliterate({ force: true });
				} finally {
					await this.queue.close();
				}
			}
		}
	}
}

export class NatsSystem implements BenchSystem {
	readonly name = "nats";
	private broker!: NatsStreamsBroker;
	private nc!: NatsConnection;
	private subject!: string;
	private topic!: Topic;
	private variant!: Variant;
	private batch?: BenchBatch;
	private reader?: RunningConsumer;

	constructor(
		private readonly servers: string,
		private readonly token: string,
	) {}

	async setup(variant: Variant): Promise<void> {
		this.variant = variant;
		this.broker = new NatsStreamsBroker({
			nats: { servers: this.servers, token: this.token },
			concurrency: variant.concurrency,
			// Park ack_wait far beyond the run so no redelivery fires mid-measurement.
			ackWait: HOUR,
		});
		await this.broker.connect();
		this.nc = await connect({ servers: this.servers, token: this.token });
		this.topic = new Topic(`bench.nats.${topicSeq++}`);
		this.subject = subjectFor(this.topic);
		const sub = new Subscription({
			topic: this.topic,
			name: "b",
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery:
				variant.mode === "broadcast"
					? DeliveryMode.Broadcast
					: DeliveryMode.Competing,
			startFrom: "new",
		});
		this.reader = await this.broker.consume(sub, async (msg) => {
			if (!this.batch) throw new Error("delivery outside a benchmark batch");
			await this.batch.deliver(msg);
		});
	}

	async runBatch(collectLatency: boolean): Promise<void> {
		const { count, concurrency } = this.variant;
		this.batch = new BenchBatch(count, collectLatency);
		await publishBatch(
			this.batch,
			this.broker,
			this.topic,
			this.variant.payload,
			concurrency,
			this.reader,
		);
	}

	async prune(): Promise<void> {
		// Bound the stream like the Flume system trims its Redis stream — acked
		// JetStream messages persist until purged, so without this the stream grows
		// across mitata iterations. Bench hygiene, not adapter behavior.
		const jsm = await jetstreamManager(this.nc);
		await jsm.streams.purge(natsStream().name, {
			filter: this.subject,
			keep: 1000,
		});
	}

	takeLatencies(): number[] {
		return this.batch?.latencies ?? [];
	}

	async teardown(): Promise<void> {
		try {
			await this.broker?.close();
		} finally {
			await this.nc?.close();
		}
	}
}
