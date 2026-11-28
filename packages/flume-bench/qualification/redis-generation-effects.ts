import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Envelope } from "@joaofnds/flume";
import type { GenerationCoverage } from "@joaofnds/flume/operator";
import {
	GenerationReplayReceipts,
	type ReplayRecord,
	type ReplaySnapshot,
} from "./generation-replay-coverage";

export interface StoredJob {
	readonly job: string;
	readonly body: Buffer;
}
function identity(body: Buffer) {
	try {
		return Envelope.parse(body).id.key();
	} catch {
		return null;
	}
}
type Snapshot = ReturnType<HostEffects["classify"]>;
export interface CoverageReport {
	readonly predecessor: Snapshot | null;
	readonly replay: {
		predecessor: ReplaySnapshot | null;
		successor: ReplaySnapshot;
		uncovered: ReplayRecord[];
	};
	readonly successor: Snapshot;
}

export class HostEffects {
	private readonly db: DatabaseSync;
	readonly replayReceipts: GenerationReplayReceipts;
	constructor(path: string) {
		this.db = new DatabaseSync(path);
		this.replayReceipts = new GenerationReplayReceipts(this.db);
		this.db.exec(`PRAGMA synchronous=FULL;
			CREATE TABLE IF NOT EXISTS outbox(scope TEXT, pos TEXT, job TEXT, eventId TEXT NOT NULL, body BLOB, PRIMARY KEY(scope,pos)) STRICT;
			CREATE TABLE IF NOT EXISTS effects(scope TEXT, eventId TEXT, job TEXT, body BLOB, PRIMARY KEY(scope,eventId)) STRICT;
			CREATE TABLE IF NOT EXISTS receipts(scope TEXT,pos TEXT,eventId TEXT,job TEXT,validUntil INTEGER, PRIMARY KEY(scope,pos)) STRICT;
			CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, evidence TEXT) STRICT;`);
	}

	close() {
		this.db.close();
	}

	issue(scope: string, pos: string, job: string, body?: Buffer) {
		const eventId = body && Envelope.parse(body).id.key();
		this.db
			.prepare("INSERT INTO outbox VALUES (?,?,?,?,?)")
			.run(scope, pos, job, eventId ?? job, body ?? null);
	}

	hasReplayEffect(scope: string, row: ReplayRecord) {
		const stored = this.db
			.prepare(
				"SELECT e.body FROM effects e JOIN receipts r ON r.scope=e.scope AND r.eventId=e.eventId AND r.job=e.job JOIN outbox o ON o.scope=r.scope AND o.pos=r.pos AND o.eventId=e.eventId AND o.body IS e.body WHERE e.scope=? AND e.eventId=? AND r.validUntil>? LIMIT 1",
			)
			.get(scope, row.eventId, Date.now());
		return (
			stored?.body instanceof Uint8Array &&
			createHash("sha256").update(stored.body).digest("hex") === row.digest
		);
	}

	copyTo(path: string) {
		this.db.prepare("VACUUM INTO ?").run(path);
		return new HostEffects(path);
	}

	loseEffect(scope: string, job: string) {
		assert.equal(
			this.db
				.prepare(
					"SELECT count(*) AS n FROM receipts WHERE scope=? AND job=? AND validUntil>?",
				)
				.get(scope, job, Date.now())?.n,
			1,
		);
		assert.equal(
			this.db
				.prepare("DELETE FROM effects WHERE scope=? AND job=?")
				.run(scope, job).changes,
			1,
		);
	}

	commit(scope: string, pos: string, job: string, body?: Buffer) {
		const issued = this.db
			.prepare("SELECT job,eventId,body FROM outbox WHERE scope=? AND pos=?")
			.get(scope, pos);
		assert.ok(issued);
		assert.equal(issued.job, job);
		if (issued.body !== null) {
			assert.ok(body);
			assert.equal(identity(body), issued.eventId);
			assert.ok(
				issued.body instanceof Uint8Array &&
					Buffer.from(issued.body).equals(body),
				"event bytes differ from host outbox",
			);
		}
		const result = this.db
			.prepare("INSERT OR IGNORE INTO effects VALUES (?,?,?,?)")
			.run(scope, issued.eventId, job, body ?? null);
		this.refresh(scope, pos);
		return result.changes;
	}

	refresh(scope: string, pos: string) {
		const saved = this.db
			.prepare(
				`INSERT OR REPLACE INTO receipts
			SELECT o.scope,o.pos,o.eventId,e.job,? FROM outbox o JOIN effects e ON e.scope=o.scope AND e.eventId=o.eventId AND e.job=o.job AND e.body IS o.body WHERE o.scope=? AND o.pos=?`,
			)
			.run(Date.now() + 3_600_000, scope, pos);
		assert.equal(saved.changes, 1);
	}
	expire(scope: string, pos: string) {
		assert.equal(
			this.db
				.prepare("UPDATE receipts SET validUntil=? WHERE scope=? AND pos=?")
				.run(Date.now() - 1, scope, pos).changes,
			1,
		);
	}

	verifyCovered(scope: string, positions: readonly string[]) {
		const receipt = this.db.prepare(
			`SELECT 1 FROM receipts r JOIN outbox o ON o.scope=r.scope AND o.pos=r.pos AND o.job=r.job AND o.eventId=r.eventId JOIN effects e ON e.scope=o.scope AND e.eventId=o.eventId AND e.job=o.job AND e.body IS o.body WHERE r.scope=? AND r.pos=? AND r.validUntil>?`,
		);
		for (const pos of positions)
			assert.ok(
				receipt.get(scope, pos, Date.now()),
				"saved handoff receipt is absent or expired",
			);
	}

	classify(
		scope: string,
		stored: ReadonlyMap<string, StoredJob>,
		pending: string[],
		unread: string[],
	) {
		const expected = this.db
			.prepare(
				`SELECT o.pos,o.job,o.eventId,o.body,r.validUntil,r.eventId AS receiptId,r.job AS observed,e.job AS effect FROM outbox o LEFT JOIN receipts r ON r.scope=o.scope AND r.pos=o.pos LEFT JOIN effects e ON e.scope=o.scope AND e.eventId=o.eventId AND e.job=o.job AND e.body IS o.body WHERE o.scope=? ORDER BY o.pos`,
			)
			.all(scope);
		const covered: string[] = [],
			gap: string[] = [],
			unknown: string[] = [];
		const unmatched = new Set(stored.keys());
		for (const row of expected) {
			const pos = String(row.pos);
			unmatched.delete(pos);
			const native = stored.get(pos);
			if (
				!native ||
				native.job !== row.job ||
				identity(native.body) !== row.eventId ||
				!(row.body instanceof Uint8Array) ||
				!Buffer.from(row.body).equals(native.body)
			)
				unknown.push(pos);
			else if (row.validUntil === null) gap.push(pos);
			else if (
				Number(row.validUntil) <= Date.now() ||
				row.observed !== row.job ||
				row.receiptId !== row.eventId ||
				row.effect !== row.job
			)
				unknown.push(pos);
			else covered.push(pos);
		}
		unknown.push(...unmatched);
		const result = {
			status: unknown.length ? "unknown" : gap.length ? "gap" : "complete",
			covered,
			gap,
			unknown,
			pending,
			unread,
		} as const;
		return result;
	}

	save(result: CoverageReport): GenerationCoverage {
		const states = [result.predecessor?.status, result.successor.status];
		const status = states.includes("unknown")
			? "unknown"
			: states.includes("gap") || result.replay.uncovered.length
				? "gap"
				: "complete";
		const row = this.db
			.prepare("INSERT INTO reports(evidence) VALUES (?)")
			.run(JSON.stringify(result));
		return { status, report: String(row.lastInsertRowid) };
	}

	read(report: string) {
		const row = this.db
			.prepare("SELECT evidence FROM reports WHERE id=?")
			.get(Number(report));
		assert.ok(row);
		return JSON.parse(String(row.evidence)) as CoverageReport;
	}
}
