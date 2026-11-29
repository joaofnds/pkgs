import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
	DeliveryAdmission,
	Flume,
	JsonCodec,
	LoggingProbe,
	SystemClock,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { type ConsumerStall, NoopBrokerProbe } from "@joaofnds/flume-nats";
import { ReconnectStrategyError, SocketClosedUnexpectedlyError } from "redis";
import { openBroker } from "../benchmark/bench-topology";
import {
	failureType,
	Inputs,
	nativePosition,
	type RedisDisconnect,
	type ReplicaConfig,
	sendWorkerReport,
	type WorkerReport,
} from "./workload-inputs";

const stop = Promise.withResolvers<void>();
let stopRequested = false;
let channelFailed = false;
const lostChannel = () => {
	if (!stopRequested) {
		channelFailed = true;
		process.exitCode = 1;
	}
	stop.resolve();
};
process.once("disconnect", lostChannel);
function report(message: WorkerReport) {
	if ((!stopRequested || message.type === "failure") && !channelFailed)
		sendWorkerReport(process, message, lostChannel);
}
// The native terminal and its underlying connection cause are available here;
// strings from application probes cannot establish a Redis disconnect.
function redisDisconnect(
	cause: unknown,
	endpoint: string,
): RedisDisconnect | undefined {
	const native =
		cause instanceof ReconnectStrategyError ? cause.socketError : cause;
	if (native instanceof SocketClosedUnexpectedlyError) return "socket-closed";
	if (!(native instanceof Error)) return;
	const { code, syscall, address, port } = native as NodeJS.ErrnoException & {
		address?: string;
		port?: number;
	};
	if (code === "ECONNRESET" && (syscall === "read" || syscall === "write"))
		return "connection-reset";
	if (code === "EPIPE" && syscall === "write") return "broken-pipe";
	const url = new URL(endpoint);
	if (
		code === "ECONNREFUSED" &&
		syscall === "connect" &&
		address === url.hostname &&
		port === Number(url.port)
	)
		return "connection-refused";
}
async function main() {
	const cfg = await Promise.race([
		once(process, "message").then(([message]) => message as ReplicaConfig),
		stop.promise.then(() => undefined),
	]);
	if (!cfg) return;
	const manifest = new TopologyManifest(cfg.deployment.declaration);
	const topic = new Topic(cfg.kind);
	const broker = openBroker(
		cfg.deployment,
		4,
		cfg.replica,
		undefined,
		Object.assign(new NoopBrokerProbe(), {
			consumerStalled(event: ConsumerStall) {
				if (event.reason === "topology_unavailable")
					report({ type: "topology-unavailable", at: performance.now() });
			},
		}),
	);
	const inputs = new Inputs(cfg.kind, cfg.seed);
	using db = new DatabaseSync(cfg.path, { timeout: 2000 });
	db.exec("PRAGMA synchronous=FULL");
	const effect = db.prepare(
		"INSERT INTO completed(id) VALUES (?) ON CONFLICT(id) DO NOTHING",
	);
	const stub = { error() {}, warn() {}, info() {}, debug() {} };
	class Probe extends LoggingProbe {
		override processed(...args: Parameters<LoggingProbe["processed"]>) {
			const [, delivery] = args;
			report({
				type: "ack",
				position: nativePosition(delivery.id),
				count: delivery.deliveryCount,
				at: performance.now(),
			});
		}
		override failed(...args: Parameters<LoggingProbe["failed"]>) {
			report({
				type: "failure",
				stage: "delivery",
				position: nativePosition(args[1].id),
				cause: failureType(args[2]),
			});
		}
		override ackFailed(...args: Parameters<LoggingProbe["ackFailed"]>) {
			const [, delivery, error] = args;
			report({
				type: "unconfirmed",
				position: nativePosition(delivery.id),
				count: delivery.deliveryCount,
				at: performance.now(),
				cause: failureType(error),
			});
		}
	}
	const worker = new Flume({
		broker,
		namespace: "workload",
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe: new Probe(stub),
	});
	const subscription = worker.on(manifest.member(topic, { name: cfg.effect }), {
		async handle(event) {
			assert.ok(typeof event.payload === "string");
			const id = Number(event.payload.slice(0, event.payload.indexOf("|")));
			assert.equal(event.id, JSON.stringify(["ingress", String(id)]));
			const input = inputs.at(id);
			assert.equal(Buffer.byteLength(event.payload) + 2, input.bytes);
			await delay(input.ms);
			// This row is the durable business result and idempotency receipt, scoped to the service database.
			if (effect.run(id).changes)
				report({ type: "commit", id, at: performance.now() });
		},
	});
	const activate = Promise.withResolvers<void>();
	process.on("message", (message) => {
		if (message === "activate") activate.resolve();
		if (message === "ping") report({ type: "pong", at: performance.now() });
		if (message === "stop") {
			stopRequested = true;
			stop.resolve();
		}
	});
	const memory = setInterval(() => {
		const { slots, bytes, waiters } = DeliveryAdmission.shared.snapshot();
		report({
			type: "memory",
			heap: process.memoryUsage().heapUsed,
			slots,
			bytes,
			waiters,
		});
	}, 250);
	try {
		await broker.connect();
		report({ type: "ready" });
		await Promise.race([activate.promise, stop.promise]);
		if (!process.connected || stopRequested || channelFailed) return;
		await worker.start();
		report({ type: "started" });
		await Promise.race([
			stop.promise,
			...(
				[
					["worker-ended", worker.ended],
					["subscription-ended", subscription.terminal],
				] as const
			).map(([stage, terminal]) =>
				terminal.then((outcome) => {
					if (stopRequested || channelFailed || !process.connected) return;
					const connection = broker.lifetime.state;
					const disconnect =
						cfg.deployment.system === "redis" &&
						outcome.status === "terminal" &&
						outcome.scope === "connection" &&
						connection.status === "terminal" &&
						connection.scope === "connection" &&
						connection.cause === outcome.cause
							? redisDisconnect(connection.cause, cfg.deployment.runtimeUrl)
							: undefined;
					report({
						type: "failure",
						stage,
						at: performance.now(),
						scope: outcome.status === "terminal" ? outcome.scope : undefined,
						redisDisconnect: disconnect,
						reason: outcome.status === "terminal" ? outcome.reason : "stopped",
						cause: failureType(
							outcome.status === "terminal" ? outcome.cause : undefined,
						),
					});
					// The supervisor has the terminal report. Keep IPC live until it
					// stops this worker so an unrelated process exit remains visible.
					return stop.promise;
				}),
			),
		]);
	} finally {
		clearInterval(memory);
		try {
			await worker.stop();
		} finally {
			await broker.close();
		}
	}
}
void main()
	.then(async () => {
		if (!stopRequested || !process.connected || !process.send) return;
		await new Promise<void>((resolve, reject) =>
			process.send?.(
				{ type: "stopped" } satisfies WorkerReport,
				(error: Error | null) => (error ? reject(error) : resolve()),
			),
		);
	})
	.catch((cause) => {
		report({ type: "failure", stage: "worker", cause: failureType(cause) });
		process.exitCode = 1;
	})
	.finally(() => {
		if (process.connected) process.disconnect?.();
	});
