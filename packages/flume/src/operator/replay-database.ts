import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
	type ReplayIntent,
	type ReplayOutcome,
	type ReplayRequest,
} from "./replay-intent";
import {
	type ReplayOptions,
	type ReplayPolicy,
	resolveReplayPolicy,
} from "./replay-policy";

type Row = Record<string, SQLOutputValue>;
export interface ReservedIntent {
	readonly intent: ReplayIntent;
	readonly body: Uint8Array;
	readonly token: string;
	readonly reservedAt: number;
}

const fields =
	"id, requestId, episode, destination, eventId, bodyHash, policyRevision, state, attempts, nextEligibleAt, deadline, possiblePublication, lastOutcome, receiptExpiresAt";
const schema = `
	CREATE TABLE IF NOT EXISTS relay_pruning (
		singleton INTEGER PRIMARY KEY CHECK(singleton=1), watermark INTEGER NOT NULL, generation INTEGER NOT NULL
	) STRICT;
	INSERT OR IGNORE INTO relay_pruning VALUES (1,0,0);
	CREATE TABLE IF NOT EXISTS relay_policy (
		singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision TEXT NOT NULL, settings TEXT NOT NULL,
		lockPath TEXT NOT NULL, lockInode TEXT NOT NULL,
		records INTEGER NOT NULL DEFAULT 0 CHECK(records>=0),
		pending INTEGER NOT NULL DEFAULT 0 CHECK(pending>=0),
		bytes INTEGER NOT NULL DEFAULT 0 CHECK(bytes>=0)
	) STRICT;
	CREATE TABLE IF NOT EXISTS relay_intents (
		id TEXT PRIMARY KEY, requestId TEXT NOT NULL, episode TEXT NOT NULL, destination TEXT NOT NULL, eventId TEXT NOT NULL,
		bodyHash TEXT NOT NULL, policyRevision TEXT NOT NULL, body BLOB, charge INTEGER NOT NULL,
		state TEXT NOT NULL CHECK(state IN ('pending','exhausted','confirmed','discarded')),
		attempts INTEGER NOT NULL, nextEligibleAt INTEGER NOT NULL, deadline INTEGER NOT NULL,
		possiblePublication INTEGER NOT NULL, lastOutcome TEXT CHECK(lastOutcome IN ('unknown','confirmed','refused','rejected')),
		token TEXT, receiptExpiresAt INTEGER,
		CHECK((state IN ('pending','exhausted')) = (body IS NOT NULL)),
		CHECK((body IS NULL) = (receiptExpiresAt IS NOT NULL))
	) STRICT;
	CREATE TRIGGER IF NOT EXISTS relay_admitted AFTER INSERT ON relay_intents BEGIN
		UPDATE relay_policy SET records=records+1,pending=pending+1,bytes=bytes+NEW.charge WHERE singleton=1;
	END;
	CREATE TRIGGER IF NOT EXISTS relay_released AFTER UPDATE OF body ON relay_intents WHEN OLD.body IS NOT NULL AND NEW.body IS NULL BEGIN
		UPDATE relay_policy SET pending=pending-1,bytes=bytes-OLD.charge+NEW.charge WHERE singleton=1;
	END;
	CREATE TRIGGER IF NOT EXISTS relay_pruned AFTER DELETE ON relay_intents BEGIN
		UPDATE relay_policy SET records=records-1,pending=pending-(OLD.body IS NOT NULL),bytes=bytes-OLD.charge WHERE singleton=1;
	END;
	CREATE INDEX IF NOT EXISTS relay_eligible ON relay_intents(state,nextEligibleAt,id);
	CREATE INDEX IF NOT EXISTS relay_expiration ON relay_intents(receiptExpiresAt) WHERE receiptExpiresAt IS NOT NULL;`;

function writable(path: string, timeout: number) {
	const uri = pathToFileURL(path);
	uri.searchParams.set("mode", "rw");
	const db = new DatabaseSync(uri.href, { timeout });
	db.exec("PRAGMA synchronous=FULL");
	return db;
}

function text(row: Row, key: string): string {
	const value = row[key];
	if (typeof value !== "string") throw new Error("invalid replay intent text");
	return value;
}
function number(row: Row, key: string): number {
	const value = row[key];
	if (typeof value !== "number" || !Number.isSafeInteger(value))
		throw new Error("invalid replay intent integer");
	return value;
}
function receipt(row: Row): ReplayIntent {
	const state = row.state;
	if (
		state !== "pending" &&
		state !== "exhausted" &&
		state !== "confirmed" &&
		state !== "discarded"
	)
		throw new Error("invalid replay intent state");
	const lastOutcome = row.lastOutcome;
	if (
		lastOutcome !== null &&
		lastOutcome !== "confirmed" &&
		lastOutcome !== "refused" &&
		lastOutcome !== "unknown" &&
		lastOutcome !== "rejected"
	)
		throw new Error("invalid replay intent outcome");
	return {
		id: text(row, "id"),
		requestId: text(row, "requestId"),
		episode: text(row, "episode"),
		destination: text(row, "destination"),
		eventId: text(row, "eventId"),
		bodyHash: text(row, "bodyHash"),
		policyRevision: text(row, "policyRevision"),
		state,
		attempts: number(row, "attempts"),
		nextEligibleAt: number(row, "nextEligibleAt"),
		deadline: number(row, "deadline"),
		possiblePublication: row.possiblePublication === 1,
		lastOutcome,
		receiptExpiresAt:
			row.receiptExpiresAt === null ? null : number(row, "receiptExpiresAt"),
	};
}
function bytes(row: Row) {
	if (!(row.body instanceof Uint8Array))
		throw new Error("missing replay bytes");
	return row.body;
}
function match(intent: ReplayIntent, request: ReplayRequest) {
	if (
		intent.requestId !== request.requestId ||
		intent.episode !== request.episode ||
		intent.destination !== request.destination ||
		intent.eventId !== request.eventId ||
		intent.bodyHash !== request.bodyHash
	)
		throw new Error("conflicting replay request binding");
	return intent;
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = work();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

export class ReplayDatabase {
	private constructor(
		readonly statePath: string,
		private readonly lockPath: string,
		private readonly lockInode: string,
		readonly policy: ReplayPolicy,
		readonly revision: string,
	) {}

	static open(directory: string, options?: ReplayOptions): ReplayDatabase {
		const root = realpathSync(directory);
		const statePath = join(root, "replay-state.sqlite");
		const lockPath = join(root, "replay-lock.sqlite");
		using db = new DatabaseSync(statePath, { timeout: 1000 });
		db.exec("PRAGMA synchronous=FULL");
		return transaction(db, () => {
			db.exec(schema);
			const prior = db
				.prepare("SELECT * FROM relay_policy WHERE singleton=1")
				.get();
			if (!prior) {
				db.prepare("ATTACH DATABASE ? AS relay_lock").run(lockPath);
				db.exec(
					"CREATE TABLE relay_lock.relay_owner (singleton INTEGER PRIMARY KEY) STRICT; INSERT INTO relay_lock.relay_owner VALUES(1)",
				);
			}
			const inode = statSync(lockPath, { bigint: true }).ino.toString();
			if (prior && (prior.lockPath !== lockPath || prior.lockInode !== inode))
				throw new Error("invalid replay relay authority");
			const policy = resolveReplayPolicy(
				options ?? (prior ? JSON.parse(text(prior, "settings")) : undefined),
			);
			const settings = JSON.stringify(policy);
			const revision = createHash("sha256").update(settings).digest("hex");
			if (prior && (prior.revision !== revision || prior.settings !== settings))
				throw new Error("conflicting replay relay policy");
			if (!prior)
				db.prepare(
					"INSERT INTO relay_policy(singleton,revision,settings,lockPath,lockInode) VALUES(1,?,?,?,?)",
				).run(revision, settings, lockPath, inode);
			return new ReplayDatabase(statePath, lockPath, inode, policy, revision);
		});
	}

	lock(): DatabaseSync | undefined {
		const lock = writable(this.lockPath, 0);
		try {
			lock.exec("BEGIN IMMEDIATE");
			if (
				statSync(this.lockPath, { bigint: true }).ino.toString() !==
					this.lockInode ||
				lock.prepare("SELECT singleton FROM relay_owner").get()?.singleton !== 1
			)
				throw new Error("invalid replay relay authority");
			return lock;
		} catch (error) {
			lock.close();
			if (
				typeof error === "object" &&
				error !== null &&
				"errcode" in error &&
				error.errcode === 5
			)
				return;
			throw error;
		}
	}

	resume(
		id: string,
		request: ReplayRequest,
		now: number,
	): ReplayIntent | undefined {
		using db = writable(this.statePath, 1000);
		const row = db
			.prepare(
				`SELECT ${fields} FROM relay_intents WHERE id=? AND (receiptExpiresAt IS NULL OR receiptExpiresAt>?)`,
			)
			.get(id, now);
		return row && match(receipt(row), request);
	}
	get(id: string, now: number) {
		using db = writable(this.statePath, 1000);
		const row = db
			.prepare(
				`SELECT ${fields},body FROM relay_intents WHERE id=? AND (receiptExpiresAt IS NULL OR receiptExpiresAt>?)`,
			)
			.get(id, now);
		return (
			row && {
				...receipt(row),
				body: row.body === null ? undefined : bytes(row),
			}
		);
	}
	page(after: string, limit: number, now: number): ReplayIntent[] {
		using db = writable(this.statePath, 1000);
		return db
			.prepare(
				`SELECT ${fields} FROM relay_intents WHERE id>? AND (receiptExpiresAt IS NULL OR receiptExpiresAt>?) ORDER BY id LIMIT ?`,
			)
			.all(after, now, limit)
			.map(receipt);
	}
	newRequestId(now: number): string {
		using db = writable(this.statePath, 1000);
		const epoch = db
			.prepare("SELECT generation FROM relay_pruning WHERE singleton=1")
			.get();
		if (!epoch) throw new Error("missing replay pruning generation");

		return [now, number(epoch, "generation"), randomUUID()].join(":");
	}

	private deleteExpired(db: DatabaseSync, now: number, limit: number) {
		const removed = Number(
			db
				.prepare(
					"DELETE FROM relay_intents WHERE id IN (SELECT id FROM relay_intents WHERE receiptExpiresAt<=? ORDER BY receiptExpiresAt LIMIT ?)",
				)
				.run(now, limit).changes,
		);
		if (removed)
			db.prepare(
				"UPDATE relay_pruning SET watermark=max(watermark, ?), generation=generation+1 WHERE singleton=1",
			).run(now);
		return removed;
	}
	prune(now: number, limit: number) {
		using db = writable(this.statePath, 1000);
		return transaction(db, () => this.deleteExpired(db, now, limit));
	}

	accept(
		id: string,
		request: ReplayRequest,
		body: Uint8Array,
		now: number,
		business?: (db: DatabaseSync) => void,
		issuance?: { readonly at: number; readonly generation: number },
	): ReplayIntent {
		using db = writable(this.statePath, 1000);
		return transaction(db, () => {
			const found = db
				.prepare(`SELECT ${fields} FROM relay_intents WHERE id=?`)
				.get(id);
			if (found) {
				const prior = match(receipt(found), request);
				if (prior.receiptExpiresAt !== null && prior.receiptExpiresAt <= now)
					throw new Error("replay receipt expired; authorize a new request");
				return prior;
			}
			if (issuance) {
				const row = db
					.prepare(
						"SELECT watermark, generation FROM relay_pruning WHERE singleton=1",
					)
					.get();
				if (!row) throw new Error("missing replay pruning generation");
				const generation = number(row, "generation");
				const lastExpiry =
					issuance.generation === generation
						? now
						: Math.max(now, number(row, "watermark"));

				if (
					issuance.generation > generation ||
					issuance.at > now ||
					issuance.at + this.policy.receiptHorizonMs <= lastExpiry
				)
					throw new Error("replay request expired; authorize a new request");
			}
			this.deleteExpired(db, now, 64);
			const charge =
				body.byteLength +
				Buffer.byteLength(JSON.stringify(request)) +
				id.length +
				this.revision.length;
			const usage = db
				.prepare(
					"SELECT records,pending,bytes FROM relay_policy WHERE singleton=1",
				)
				.get();
			if (
				!usage ||
				number(usage, "records") >= this.policy.maxRecords ||
				number(usage, "pending") >= this.policy.maxPending ||
				number(usage, "bytes") + charge > this.policy.maxBytes
			)
				throw new Error("replay store capacity exhausted");
			const row = db
				.prepare(
					`INSERT INTO relay_intents(id,requestId,episode,destination,eventId,bodyHash,policyRevision,body,charge,state,attempts,nextEligibleAt,deadline,possiblePublication)
				VALUES(?,?,?,?,?,?,?,?,?,'pending',0,?,?,0) RETURNING ${fields}`,
				)
				.get(
					id,
					request.requestId,
					request.episode,
					request.destination,
					request.eventId,
					request.bodyHash,
					this.revision,
					body,
					charge,
					now,
					now + this.policy.episodeMs,
				);
			if (!row) throw new Error("replay intent was not stored");
			const result: unknown = business?.(db);
			if (result && typeof result === "object" && "then" in result) {
				void Promise.resolve(result).catch(() => {});
				throw new Error("replay business transaction must be synchronous");
			}
			return receipt(row);
		});
	}

	discard(id: string, now: number): boolean {
		using db = writable(this.statePath, 1000);
		return (
			db
				.prepare(
					"UPDATE relay_intents SET state='discarded',body=NULL,charge=charge-length(body),receiptExpiresAt=max(?,deadline-?)+? WHERE id=? AND state='exhausted'",
				)
				.run(now, this.policy.episodeMs, this.policy.receiptHorizonMs, id)
				.changes === 1
		);
	}

	reserve(
		now: number,
		capacity: number,
		active: readonly string[],
		specific: string | undefined,
		delay: (attempt: number) => number,
	): ReservedIntent[] {
		using db = writable(this.statePath, 1000);
		const filter =
			(active.length
				? ` AND id NOT IN (${active.map(() => "?").join(",")})`
				: "") + (specific === undefined ? "" : " AND id=?");
		const args = specific === undefined ? active : [...active, specific];
		return transaction(db, () => {
			db.prepare(
				`UPDATE relay_intents SET state='exhausted', token=NULL WHERE id IN
				(SELECT id FROM relay_intents WHERE state='pending' AND (deadline<=? OR attempts>=?) ${filter} LIMIT 256)`,
			).run(now, this.policy.maxAttempts, ...args);
			const rows = db
				.prepare(
					`SELECT ${fields},body FROM relay_intents WHERE state='pending' AND attempts<? AND deadline>? AND nextEligibleAt<=? ${filter} ORDER BY nextEligibleAt,id LIMIT ?`,
				)
				.all(this.policy.maxAttempts, now, now, ...args, capacity);
			return rows.map((row) => {
				const intent = receipt(row);
				const token = randomUUID();
				const attempts = intent.attempts + 1;
				const nextEligibleAt = now + delay(attempts);
				db.prepare(
					"UPDATE relay_intents SET attempts=?,token=?,nextEligibleAt=? WHERE id=?",
				).run(attempts, token, nextEligibleAt, intent.id);
				return {
					intent: { ...intent, attempts, nextEligibleAt },
					body: bytes(row),
					token,
					reservedAt: now,
				};
			});
		});
	}

	handoff(reserved: ReservedIntent): void {
		using db = writable(this.statePath, 1000);
		if (
			db
				.prepare(
					"UPDATE relay_intents SET lastOutcome='unknown',possiblePublication=1 WHERE id=? AND token=? AND state='pending'",
				)
				.run(reserved.intent.id, reserved.token).changes !== 1
		)
			throw new Error("stale relay reservation");
	}
	finish(reserved: ReservedIntent, outcome: ReplayOutcome, now: number): void {
		using db = writable(this.statePath, 1000);
		const intent = reserved.intent;
		const confirmed = outcome === "confirmed";
		const state = confirmed
			? "confirmed"
			: intent.attempts >= this.policy.maxAttempts || now >= intent.deadline
				? "exhausted"
				: "pending";
		const possible =
			intent.possiblePublication || confirmed || outcome === "unknown";
		db.prepare(
			`UPDATE relay_intents SET state=?,token=NULL,lastOutcome=?,possiblePublication=?,
			body=CASE WHEN ? THEN NULL ELSE body END, charge=CASE WHEN ? THEN charge-length(body) ELSE charge END,receiptExpiresAt=?
			WHERE id=? AND token=? AND state='pending'`,
		).run(
			state,
			outcome,
			Number(possible),
			Number(confirmed),
			Number(confirmed),
			confirmed
				? Math.max(now, reserved.reservedAt) + this.policy.receiptHorizonMs
				: null,
			intent.id,
			reserved.token,
		);
	}
}
