import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { getPriority } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Deployment } from "../benchmark/bench-topology";
import { createServiceDatabase } from "./workload-effect";
import {
	type Kind,
	type RedisDisconnect,
	type ReplicaConfig,
	type WorkerReport,
	workloads,
} from "./workload-inputs";
import type { WorkloadLedger } from "./workload-ledger";

export async function bounded<T>(
	operation: Promise<T>,
	ms: number,
	label: string,
) {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(label)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export class WorkloadFleet {
	private readonly stopWorkers: (() => Promise<void>)[] = [];
	private readonly memory = new Map<
		number,
		{ heap: number; slots: number; bytes: number; waiters: number }
	>();
	readonly pids: number[] = [];
	readonly clockErrorMs: number[] = [];
	private failure?: Error;
	private natsCut?: { since: number; observedMs: number | null };
	observeNatsCut(since: number) {
		const cut: { since: number; observedMs: number | null } = {
			since,
			observedMs: null,
		};
		this.natsCut = cut;
		return () => ({
			status:
				cut.observedMs === null
					? "no-topology-interruption-observed"
					: "topology-unavailable",
			observedMs: cut.observedMs,
		});
	}
	private primaryLoss?: {
		since: number;
		disconnects: {
			replica: string;
			cause: RedisDisconnect;
			observedMs: number;
		}[];
	};
	get error() {
		return this.failure;
	}
	assertHealthy() {
		if (this.failure) throw this.failure;
	}
	beginRedisPrimaryLoss(since: number) {
		this.assertHealthy();
		assert.ok(!this.primaryLoss);
		this.primaryLoss = { since, disconnects: [] };
	}
	endRedisPrimaryLoss() {
		this.assertHealthy();
		assert.ok(this.primaryLoss);
		const { disconnects } = this.primaryLoss;
		this.primaryLoss = undefined;
		return disconnects;
	}
	constructor(
		private readonly ledger: WorkloadLedger,
		private readonly root: string,
		private readonly kind: Kind,
		private readonly niceAboveRunner: number,
	) {
		for (const effect of workloads[kind].effects)
			createServiceDatabase(this.dbPath(effect));
	}
	dbPath(effect: string) {
		return join(this.root, `${effect}.sqlite`);
	}
	durableReceiptCounts() {
		return Object.fromEntries(
			workloads[this.kind].effects.map((scope) => {
				using db = new DatabaseSync(this.dbPath(scope), {
					readOnly: true,
					timeout: 2000,
				});
				return [
					scope,
					Number(
						db.prepare("SELECT count(*) AS receipts FROM completed").get()
							?.receipts,
					),
				];
			}),
		);
	}
	async start(deployment: Deployment, seed: number) {
		this.assertHealthy();
		assert.ok(
			!this.primaryLoss,
			"cannot start successor workers before the previous cut closes",
		);
		const startReplica = async (i: number) => {
			const scopes = workloads[this.kind].effects,
				scope = scopes[i % scopes.length];
			const state = this.ledger.effects.get(scope);
			assert.ok(state);
			const cfg: ReplicaConfig = {
				deployment,
				seed,
				kind: this.kind,
				effect: scope,
				path: this.dbPath(scope),
				replica: `replica-${i}`,
			};
			const entry = join(dirname(process.argv[1]), "workload-replica.js");
			const child = spawn(
				"nice",
				["-n", String(this.niceAboveRunner), process.execPath, entry],
				{
					// The parent owns broker administration. A worker receives only its runtime deployment over IPC.
					env: { PATH: process.env.PATH },
					stdio: ["ignore", "ignore", "inherit", "ipc"],
				},
			);
			let stopping = false,
				acknowledgedStop = false,
				offset = 0;
			const clock = { replica: i, errorMs: 0 };
			const failed = Promise.withResolvers<Error>();
			const fail = (error: Error) => {
				this.failure ??= error;
				failed.resolve(error);
			};
			const startup = <T>(operation: Promise<T>, ms: number, label: string) =>
				bounded(
					Promise.race([
						operation,
						failed.promise.then((error) => {
							throw error;
						}),
					]),
					ms,
					label,
				);
			const exited = once(child, "close");
			child.once("disconnect", () => {
				if (!stopping) fail(new Error(`${scope}/${cfg.replica} lost IPC`));
			});
			exited.then(
				([code, signal]) => {
					if (!stopping || !acknowledgedStop || code !== 0 || signal)
						fail(
							new Error(
								`${scope}/${cfg.replica} exited ${String(code ?? signal)}`,
							),
						);
				},
				() => fail(new Error(`${scope}/${cfg.replica} process error`)),
			);
			// A failed spawn has no pid and reports only through the error event that exited handles.
			assert.ok(child.pid);
			this.pids.push(child.pid);

			this.stopWorkers.push(async () => {
				if (stopping) {
					await exited;
					return;
				}
				stopping = true;
				try {
					if (child.connected)
						child.send("stop", (error) => {
							if (error)
								fail(new Error(`${scope}/${cfg.replica} stop IPC failed`));
						});
					await bounded(exited, 5000, "replica stop timeout");
				} finally {
					if (child.exitCode === null && !child.signalCode) {
						child.kill("SIGKILL");
						await exited;
					}
				}
			});
			const ready = Promise.withResolvers<void>(),
				started = Promise.withResolvers<void>();
			let pong = Promise.withResolvers<number>();
			child.on("message", (m: WorkerReport) => {
				switch (m.type) {
					case "topology-unavailable": {
						const cut = this.natsCut;
						const at = m.at + offset;
						if (cut && at >= cut.since)
							cut.observedMs = Math.min(
								cut.observedMs ?? Infinity,
								at - cut.since,
							);
						break;
					}
					case "stopped":
						if (!stopping)
							fail(
								new Error(`${scope}/${cfg.replica} stopped without request`),
							);
						acknowledgedStop = true;
						break;
					case "ready":
						ready.resolve();
						break;
					case "started":
						started.resolve();
						break;
					case "pong":
						pong.resolve(m.at);
						break;
					case "failure":
						if (
							deployment.system === "redis" &&
							this.primaryLoss &&
							(m.stage === "worker-ended" ||
								m.stage === "subscription-ended") &&
							m.scope === "connection" &&
							m.reason === "exhausted" &&
							m.redisDisconnect &&
							m.at !== undefined &&
							m.at + offset - clock.errorMs >= this.primaryLoss.since
						) {
							this.primaryLoss.disconnects.push({
								replica: cfg.replica,
								cause: m.redisDisconnect,
								observedMs: performance.now() - this.primaryLoss.since,
							});
							break;
						}
						fail(
							new Error(
								`${scope}/${cfg.replica} ${m.stage} ${m.reason ?? m.position ?? ""} ${m.cause}`,
							),
						);
						break;
					case "commit":
						state.recordCommit(m.id, m.at + offset, clock);
						break;
					case "ack":
					case "unconfirmed":
						state.recordClientOutcome(m, offset, clock);
						if (m.count > 1) this.ledger.redelivered++;
						break;
					case "memory": {
						if (
							!Number.isSafeInteger(m.slots) ||
							m.slots < 0 ||
							m.slots > 4 ||
							!Number.isSafeInteger(m.waiters) ||
							m.waiters < 0 ||
							m.waiters > 1 ||
							!Number.isSafeInteger(m.bytes) ||
							m.bytes < m.slots * 65536 ||
							m.bytes >
								m.slots * (deployment.system === "redis" ? 65536 : 66048)
						) {
							fail(
								new Error(`${cfg.replica} exceeded declared delivery bounds`),
							);
							break;
						}
						this.memory.set(i, m);
						const memory = [...this.memory.values()];
						this.ledger.peak(
							"workersHeapBytes",
							memory.reduce((n, v) => n + v.heap, 0),
						);
						this.ledger.peak(
							"workerDeliveryCredits",
							memory.reduce((n, v) => n + v.slots, 0),
						);
						this.ledger.peak(
							"workerDeliveryBytes",
							memory.reduce((n, v) => n + v.bytes, 0),
						);
						this.ledger.peak(
							"workerDeliveryWaiters",
							memory.reduce((n, v) => n + v.waiters, 0),
						);
						break;
					}
				}
			});
			child.send(cfg);
			await startup(ready.promise, 15000, "replica startup timeout");
			assert.equal(
				getPriority(child.pid) - getPriority(),
				this.niceAboveRunner,
				`${cfg.replica} runs at a nice value other than ${this.niceAboveRunner} above the runner`,
			);
			let best = Infinity;
			for (let n = 0; n < 5; n++) {
				pong = Promise.withResolvers<number>();
				const sent = performance.now();
				child.send("ping");
				const t = await startup(
						pong.promise,
						1000,
						"replica calibration timeout",
					),
					received = performance.now(),
					rtt = received - sent;
				if (rtt < best) {
					best = rtt;
					offset = (sent + received) / 2 - t;
				}
			}
			clock.errorMs = best / 2;
			this.clockErrorMs.push(clock.errorMs);
			child.send("activate");
			await startup(started.promise, 15000, "subscription startup timeout");
		};
		const results = await Promise.allSettled([0, 1, 2, 3].map(startReplica));
		for (const result of results)
			if (result.status === "rejected") throw result.reason;
	}
	async close() {
		await Promise.all(this.stopWorkers.map((stop) => stop()));
	}
}
