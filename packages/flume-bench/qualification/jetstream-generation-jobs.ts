import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Envelope, EventId, JsonCodec } from "@joaofnds/flume";
import {
	GenerationCoverage,
	GenerationIntent,
	type SettlementEvidenceRead,
} from "@joaofnds/flume/operator";
import {
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import {
	GenerationReplayReceipts,
	type ReplayRecord,
	type ReplaySnapshot,
	replayRecord,
} from "./generation-replay-coverage";
import { LocalJetStreamGeneration } from "./jetstream-generation-domain";
import { eventually } from "./local-broker-lab";

export const namespace = "jobs";
export const clock = { now: () => new Date("2026-01-01T00:00:00Z") };
export const codec = new JsonCodec();
export function frame(job: string) {
	return new Envelope({
		id: new EventId({ producer: namespace, value: job }),
		dispatchedAt: clock.now(),
		payload: codec.encode(job),
	}).toBytes();
}

interface Position {
	seq: number;
	job: string;
	body: string;
}
interface Report {
	replay: { source: ReplaySnapshot | null; successor: ReplaySnapshot };
	op: string;
	source: Position[];
	settled: string[];
	pending: number;
	unread: number;
	successor: Position[];
	status: GenerationCoverage["status"];
	detail: string;
}

export class JetStreamGenerationJobs {
	readonly replayReceipts: GenerationReplayReceipts;
	constructor(private readonly db: DatabaseSync) {
		this.replayReceipts = new GenerationReplayReceipts(db);
		db.exec(`PRAGMA synchronous=FULL;
		CREATE TABLE IF NOT EXISTS outbox (generation TEXT,seq INTEGER,job TEXT,body TEXT,confirmed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(generation,seq), UNIQUE(generation,job)) STRICT;
		CREATE TABLE IF NOT EXISTS effects (id TEXT PRIMARY KEY,job TEXT NOT NULL, generation TEXT NOT NULL) STRICT;
		CREATE TABLE IF NOT EXISTS receipts (generation TEXT,job TEXT,PRIMARY KEY(generation,job)) STRICT;
		CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;`);
	}
	issue(generation: string, seq: number, job: string) {
		this.db
			.prepare("INSERT INTO outbox(generation,seq,job,body) VALUES(?,?,?,?)")
			.run(generation, seq, job, Buffer.from(frame(job)).toString("base64"));
	}
	confirm(generation: string, seq: number) {
		assert.equal(
			this.db
				.prepare("UPDATE outbox SET confirmed=1 WHERE generation=? AND seq=?")
				.run(generation, seq).changes,
			1,
		);
	}
	complete(generation: string, id: string, job: string) {
		assert.equal(id, new EventId({ producer: namespace, value: job }).key());
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const effect = this.db
				.prepare("INSERT INTO effects VALUES(?,?,?) ON CONFLICT(id) DO NOTHING")
				.run(id, job, generation);
			assert.equal(
				this.db.prepare("SELECT job FROM effects WHERE id=?").get(id)?.job,
				job,
			);
			this.db
				.prepare("INSERT OR IGNORE INTO receipts VALUES(?,?)")
				.run(generation, job);
			this.db.exec("COMMIT");
			return Number(effect.changes);
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}
	private receipt(generation: string, job: string) {
		return this.db
			.prepare(
				"SELECT 1 FROM receipts JOIN effects USING(job) WHERE receipts.generation=? AND receipts.job=?",
			)
			.get(generation, job);
	}

	private rows(generation: string) {
		return this.db
			.prepare(
				"SELECT seq,job,body,confirmed FROM outbox WHERE generation=? ORDER BY seq",
			)
			.all(generation)
			.map((row) => ({
				seq: Number(row.seq),
				job: String(row.job),
				body: String(row.body),
				confirmed: row.confirmed === 1,
			}));
	}
	private async stored(manager: JetStreamManager, name: string, row: Position) {
		const entry = await manager.streams.getMessage(name, { seq: row.seq });
		if (!entry) return "gap" as const;
		return Buffer.from(entry.data).toString("base64") === row.body
			? ("complete" as const)
			: ("unknown" as const);
	}
	hasReplayEffect(row: ReplayRecord) {
		const intents = this.db
			.prepare(
				"SELECT o.body FROM effects e JOIN receipts r ON r.job=e.job JOIN outbox o ON o.generation=r.generation AND o.job=r.job WHERE e.id=?",
			)
			.all(row.eventId);
		return intents.some(
			(intent) =>
				createHash("sha256")
					.update(Buffer.from(String(intent.body), "base64"))
					.digest("hex") === row.digest,
		);
	}
	private async replaySnapshot(
		manager: JetStreamManager,
		route: ReturnType<LocalJetStreamGeneration["route"]>,
		saved?: ReplayRecord[],
	): Promise<ReplaySnapshot> {
		const { stream, durable, subject } = route.replay;
		const [info, cursor] = await eventually(async () => {
			const inspected = await Promise.all([
				route.topology.inspectStream(manager, route.member.parking, "replay"),
				route.topology.inspectConsumer(manager, route.member, "replay"),
			]);
			for (const { cluster } of inspected)
				assert.equal(
					cluster?.replicas?.filter((r) => r.current && !r.offline).length,
					2,
				);

			return inspected;
		});
		const state = info.state;
		const length =
			state.messages === 0 ? 0 : state.last_seq - state.first_seq + 1;
		assert.ok(
			saved || length <= 256,
			"generation coverage unknown: replay inventory exceeds local limit",
		);
		const positions = saved
			? saved.map((row) => Number(row.position))
			: Array.from({ length }, (_, i) => state.first_seq + i);
		const records: ReplayRecord[] = [];
		for (const position of positions) {
			const msg = await manager.streams.getMessage(stream.name, {
				seq: position,
			});
			if (!msg && !saved) continue;
			assert.ok(
				msg && msg.seq === position && msg.subject === subject,
				"generation coverage gap: replay position missing",
			);
			const ids = msg.header.values("Flume-Replay-Id");
			assert.equal(
				ids.length,
				1,
				"generation coverage unknown: invalid replay headers",
			);
			records.push(
				replayRecord(stream.name, durable, String(position), ids[0], msg.data),
			);
		}
		if (saved)
			assert.deepEqual(
				records,
				saved,
				"saved JetStream replay evidence differs",
			);
		else {
			this.replayReceipts.requireRetained(stream.name, durable, records);
			assert.equal(
				records.length,
				state.messages,
				"generation coverage unknown: replay history changed",
			);
			assert.ok(
				cursor.num_pending + cursor.num_ack_pending <= records.length,
				"generation coverage unknown: replay cursor",
			);
		}
		return {
			records,
			pending: cursor.num_ack_pending,
			unread: cursor.num_pending,
		};
	}
	private uncoveredReplays(snapshot: ReplaySnapshot) {
		return snapshot.records.filter(
			(row) => !this.replayReceipts.has(row) || !this.hasReplayEffect(row),
		);
	}
	private save(report: Report): GenerationCoverage {
		const row = this.db
			.prepare("INSERT INTO reports(body) VALUES(?)")
			.run(JSON.stringify(report));
		return { status: report.status, report: String(row.lastInsertRowid) };
	}
	read(ref: string): Report {
		const row = this.db
			.prepare("SELECT body FROM reports WHERE id=?")
			.get(Number(ref));
		assert.ok(row);
		return JSON.parse(String(row.body));
	}
	async reconcile(
		domain: LocalJetStreamGeneration,
		intent: GenerationIntent,
		read: SettlementEvidenceRead,
	): Promise<GenerationCoverage> {
		const nc = await domain.connection("nats-a", `admin-${intent.to}`);
		try {
			const js = jetstream(nc);
			const manager = await eventually(() => jetstreamManager(nc));
			const target = domain.route(intent.to);
			const ready = (route: typeof target) =>
				eventually(async () => {
					const stream = await route.topology.inspectStream(
						manager,
						route.member.topic,
					);
					const consumer = await route.topology.inspectConsumer(
						manager,
						route.member,
					);
					for (const { cluster } of [stream, consumer])
						assert.equal(
							cluster?.replicas?.filter((replica) => replica.current).length,
							2,
						);
					return { stream, consumer };
				});
			const { stream: info } = await read(() => ready(target));
			const replayView = (generation: string) =>
				read(() => this.replaySnapshot(manager, domain.route(generation)));
			const replay = {
				source: intent.from ? await replayView(intent.from) : null,
				successor: await replayView(intent.to),
			};
			const uncovered = [
				...this.uncoveredReplays(replay.successor),
				...(replay.source ? this.uncoveredReplays(replay.source) : []),
			];
			const report: Report = {
				replay,
				op: intent.operationId,
				source: [],
				settled: [],
				pending: 0,
				unread: 0,
				successor: [],
				status: "complete",
				detail: "",
			};
			const fail = (status: "unknown" | "gap", detail: string) =>
				this.save({ ...report, status, detail });
			if (!intent.from) {
				if (uncovered.length) return fail("gap", "unaccounted initial replay");
				if (info.state.messages)
					return fail("unknown", "unexpected initial successor entries");
				return this.save(report);
			}

			const source = domain.route(intent.from);
			const { stream: history, consumer: cursor } = await read(() =>
				ready(source),
			);
			const outstanding: Position[] = [];
			for (const row of this.rows(intent.from)) {
				const stored = await read(() => this.stored(manager, source.name, row));
				if (stored === "unknown" || (row.confirmed && stored === "gap"))
					return fail(
						stored,
						`confirmed or conflicting source body at ${row.seq}`,
					);
				if (stored === "complete") report.source.push(row);
				if (
					this.db
						.prepare("SELECT 1 FROM effects WHERE generation=? AND job=?")
						.get(intent.from, row.job)
				) {
					if (!this.receipt(intent.from, row.job))
						return fail("unknown", "settled job with expired effect evidence");
					report.settled.push(row.job);
					continue;
				}
				outstanding.push({ ...row, seq: outstanding.length + 1 });
			}
			if (history.state.messages !== report.source.length)
				return fail("unknown", "unaccounted source entry");
			if (uncovered.length)
				return fail("gap", `unaccounted replay ${JSON.stringify(uncovered)}`);
			report.pending = cursor.num_ack_pending;
			report.unread = cursor.num_pending;
			for (const row of outstanding) {
				const state = (await read(() => manager.streams.info(target.name)))
					.state;
				if (state.last_seq === row.seq - 1) {
					const ack = await js.publish(
						target.subject,
						Buffer.from(row.body, "base64"),
						{
							expect: { streamName: target.name, lastSequence: row.seq - 1 },
							timeout: 2000,
						},
					);
					assert.equal(ack.seq, row.seq);
				}
				const observed = await read(() =>
					this.stored(manager, target.name, row),
				);
				if (observed !== "complete")
					return fail(observed, `transferred successor body at ${row.seq}`);
				report.successor.push(row);
			}
			for (const row of this.rows(intent.to)) {
				if (row.seq !== report.successor.length + 1)
					return fail("unknown", "unexpected successor position");
				const observed = await read(() =>
					this.stored(manager, target.name, row),
				);
				if (observed !== "complete")
					return fail(observed, `admitted successor body at ${row.seq}`);
				report.successor.push(row);
			}
			if (
				(await read(() => manager.streams.info(target.name))).state.messages !==
				report.successor.length
			)
				return fail("unknown", "unaccounted successor entry");
			return this.save(report);
		} finally {
			await nc.close();
		}
	}
	async verify(
		domain: LocalJetStreamGeneration,
		intent: GenerationIntent,
		reference: string,
	) {
		const report = this.read(reference);
		assert.equal(report.op, intent.operationId);
		assert.equal(report.status, "complete");
		const nc = await domain.connection("nats-b", `admin-${intent.to}`);
		try {
			const manager = await jetstreamManager(nc);
			const active = domain.isActive(intent);
			for (const [generation, cut] of [
				[intent.from, report.replay.source],
				[intent.to, report.replay.successor],
			] as const) {
				if (!generation || !cut) continue;
				const current = await this.replaySnapshot(
					manager,
					domain.route(generation),
					active ? cut.records : undefined,
				);
				if (!active)
					assert.deepEqual(
						current,
						cut,
						"JetStream replay changed before activation",
					);
				assert.deepEqual(
					this.uncoveredReplays(current),
					[],
					"generation coverage gap: replay effect missing",
				);
			}
			const verify = async (generation: string, rows: Position[]) => {
				const route = domain.route(generation);
				await route.topology.inspectStream(manager, route.member.topic);
				for (const row of rows) {
					const status = await this.stored(manager, route.name, row);
					if (status !== "complete")
						throw new Error(
							`generation coverage ${status} at ${generation} sequence ${row.seq}`,
						);
				}
			};
			if (intent.from) {
				await verify(intent.from, report.source);
				for (const job of report.settled)
					assert.ok(
						this.receipt(intent.from, job),
						"settled job evidence expired",
					);
			}
			await verify(intent.to, report.successor);
		} finally {
			await nc.close();
		}
	}
}
