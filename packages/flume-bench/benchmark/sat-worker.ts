import { natsToken } from "./bench-endpoints";
// One saturation load unit, run on its own thread. role:"producer" publishes as
// fast as a bounded in-flight window allows (pausable, so the orchestrator can
// cap the unconsumed backlog); role:"consumer" acks every delivery. Both stream
// periodic counters for backlog throttling. Measurement replies pair the current
// confirmed count with the consumer's monotonic clock.

import { inspect } from "node:util";
import { parentPort, workerData } from "node:worker_threads";
import {
	type Broker,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { NatsStreamsBroker } from "@joaofnds/flume-nats";
import { RedisStreamsBroker } from "@joaofnds/flume-redis";
import type { MainToWorker, WorkerConfig, WorkerToMain } from "./sat-types";

type ManagedBroker = Broker & {
	connect(): Promise<void>;
	close(): Promise<void>;
};

const HOUR = 3_600_000;
const cfg = workerData as WorkerConfig;
const port = parentPort;
if (port === null) throw new Error("sat-worker must run as a worker thread");

let published = 0;
let processed = 0;
let resume: PromiseWithResolvers<void> | undefined;
const stop = Promise.withResolvers<void>();
let stopped = false;

port.on("message", (msg: MainToWorker) => {
	if (msg.type === "snapshot") {
		post({
			type: "snapshot",
			round: msg.round,
			processed,
			timeMs: performance.now(),
		});
	} else if (msg.type === "pause") resume ??= Promise.withResolvers<void>();
	else if (msg.type === "resume") {
		resume?.resolve();
		resume = undefined;
	} else if (msg.type === "stop") {
		stopped = true;
		resume?.resolve();
		stop.resolve();
	}
});

function post(msg: WorkerToMain): void {
	port?.postMessage(msg);
}

function makeBroker(): ManagedBroker {
	if (cfg.system === "nats") {
		return new NatsStreamsBroker({
			nats: { servers: cfg.url, token: natsToken },
			concurrency: cfg.readCount,
			ackWait: HOUR,
		});
	}
	return new RedisStreamsBroker({
		redis: { url: cfg.url },
		readTimeout: 50,
		readCount: cfg.readCount,
		consumerName: cfg.consumerName,
		reclaim: {
			interval: HOUR,
			minIdleTime: HOUR,
			throughputThreshold: 1e9,
		},
		broadcast: { heartbeatInterval: HOUR, heartbeatTtl: 2 * HOUR },
		reaper: { interval: HOUR, trim: false },
	});
}

function subscription(): Subscription {
	return new Subscription({
		topic: new Topic(cfg.topic),
		name: cfg.subName,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
		startFrom: "new",
	});
}

async function pump(broker: Broker): Promise<void> {
	const topic = new Topic(cfg.topic);
	const body = Buffer.alloc(Math.max(cfg.payload, 8), 1);
	const publish = async () => {
		try {
			while (!stopped) {
				if (resume) {
					await resume.promise;
					continue;
				}
				await broker.publish(topic, body);
				published++;
			}
		} catch (error) {
			stopped = true;
			resume?.resolve();
			throw error;
		}
	};
	const results = await Promise.allSettled(
		Array.from({ length: cfg.pubInflight }, publish),
	);
	const failed = results.find((result) => result.status === "rejected");
	if (failed) throw failed.reason;
}

async function main(): Promise<void> {
	const broker = makeBroker();
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => broker.close());
	await broker.connect();
	const ticker = setInterval(
		() => post({ type: "stat", published, processed }),
		250,
	);

	cleanup.defer(() => clearInterval(ticker));
	if (cfg.role === "consumer") {
		const failed = Promise.withResolvers<void>();
		void failed.promise.catch(() => {});
		const running = await broker.consume(subscription(), async (msg) => {
			try {
				await msg.ack();
				processed++;
			} catch (error) {
				failed.reject(error);
				throw error;
			}
		});
		cleanup.defer(() => running.stop());
		const cancel = running.lifetime.observeTerminal((outcome) => {
			if (!stopped)
				failed.reject(new Error("consumer ended", { cause: outcome }));
		});
		cleanup.defer(cancel);
		post({ type: "ready" });
		await Promise.race([stop.promise, failed.promise]);
	} else {
		post({ type: "ready" });
		await pump(broker);
	}

	post({ type: "stat", published, processed });
}

main()
	.then(
		() => post({ type: "stopped" }),
		(error) =>
			post({
				type: "error",
				message: inspect(error, { depth: 4, showHidden: true }),
			}),
	)
	.finally(() => port.close());
