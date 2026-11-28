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
import { Worker as BullWorker, Job, Queue } from "bullmq";
import { BenchBatch } from "./bench-batch";
import {
	type BenchNatsConnection,
	declarationFor,
	openBroker,
	type ProvisionedFixture,
	provisionNats,
	provisionRedis,
} from "./bench-topology";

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

abstract class FlumeBenchmark implements BenchSystem {
	abstract readonly name: string;
	private broker?: ReturnType<typeof openBroker>;
	private fixture?: ProvisionedFixture;
	private topic!: Topic;
	private variant!: Variant;
	private batch?: BenchBatch;
	private reader?: RunningConsumer;

	protected abstract provision(
		topic: string,
		variant: Variant,
	): Promise<ProvisionedFixture>;

	async setup(variant: Variant): Promise<void> {
		this.variant = variant;
		this.topic = new Topic(`bench.${this.name}.${topicSeq++}`);
		this.fixture = await this.provision(this.topic.name, variant);
		const instanceId = variant.mode === "broadcast" ? "member" : undefined;
		this.broker = openBroker(
			this.fixture.deployment,
			variant.concurrency,
			undefined,
			instanceId,
		);
		await this.broker.connect();
		const sub = new Subscription({
			topic: this.topic,
			name: "b",
			execution: { slots: variant.concurrency },
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery:
				variant.mode === "broadcast"
					? DeliveryMode.Broadcast
					: DeliveryMode.Competing,
			startFrom: "new",
			instanceId,
		});
		this.reader = await this.broker.consume(sub, async (msg) => {
			if (!this.batch) throw new Error("delivery outside a benchmark batch");
			await this.batch.deliver(msg);
		});
	}
	async runBatch(collectLatency: boolean): Promise<void> {
		if (!this.broker) throw new Error("benchmark has not started");
		this.batch = new BenchBatch(this.variant.count, collectLatency);
		await publishBatch(
			this.batch,
			this.broker,
			this.topic,
			this.variant.payload,
			this.variant.concurrency,
			this.reader,
		);
	}
	async prune(): Promise<void> {
		await this.fixture?.prune(this.topic);
	}
	takeLatencies(): number[] {
		return this.batch?.latencies ?? [];
	}
	async teardown(): Promise<void> {
		try {
			await this.broker?.close();
		} finally {
			await this.fixture?.close();
		}
	}
}

function batchDeclaration(topic: string, variant: Variant) {
	return declarationFor([
		{
			name: topic,
			subscriptions: [
				{
					name: "b",
					execution: { slots: variant.concurrency },
					delivery: variant.mode,
					instanceId: variant.mode === "broadcast" ? "member" : undefined,
					maxAttempts: 1,
				},
			],
		},
	]);
}

export class FlumeSystem extends FlumeBenchmark {
	readonly name = "flume";
	constructor(
		private readonly runtimeUrl: string,
		private readonly adminUrl: string,
	) {
		super();
	}
	protected provision(topic: string, variant: Variant) {
		return provisionRedis(
			batchDeclaration(topic, variant),
			this.runtimeUrl,
			this.adminUrl,
		);
	}
}

export class NatsSystem extends FlumeBenchmark {
	readonly name = "nats";
	constructor(
		private readonly runtime: BenchNatsConnection,
		private readonly admin: BenchNatsConnection,
	) {
		super();
	}
	protected provision(topic: string, variant: Variant) {
		const bytes = (variant.count + 1000) * (variant.payload + 512);
		return provisionNats(
			batchDeclaration(topic, variant),
			this.runtime,
			this.admin,
			bytes,
		);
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
