import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { GenerationIntent } from "@joaofnds/flume/operator";

/** The local infrastructure owner keeps this database outside the candidate deployment journal. */
export class JetStreamGenerationWitness {
	constructor(private readonly db: DatabaseSync) {}

	initialize(authority: string) {
		this.db.exec(
			"PRAGMA synchronous=FULL; CREATE TABLE witness (singleton INTEGER PRIMARY KEY CHECK(singleton=1), authority TEXT NOT NULL, active TEXT, committed TEXT, pending TEXT, attempt TEXT) STRICT",
		);
		this.db
			.prepare("INSERT INTO witness VALUES(1,?,NULL,NULL,NULL,NULL)")
			.run(authority);
	}

	private read() {
		const row = this.db
			.prepare("SELECT * FROM witness WHERE singleton=1")
			.get();
		assert.ok(row);
		return row;
	}

	verifyAuthority(authority: string) {
		assert.equal(
			this.read().authority,
			authority,
			"journal differs from infrastructure authority",
		);
	}

	reserve(intent: GenerationIntent, attempt: string): "active" | "reserved" {
		const { authority, from, to, operationId } = intent;
		this.verifyAuthority(authority);
		const row = this.read();
		if (
			row.pending === null &&
			row.active === to &&
			row.committed === operationId
		)
			return "active";
		if (
			row.active !== from ||
			(row.pending !== null && row.pending !== operationId)
		)
			throw new Error("stale deployment witness");
		const result = this.db
			.prepare(
				"UPDATE witness SET pending=?,attempt=? WHERE singleton=1 AND authority=? AND active IS ? AND (pending IS NULL OR pending=?)",
			)
			.run(operationId, attempt, authority, from, operationId);
		assert.equal(result.changes, 1, "concurrent generation reservation");
		return "reserved";
	}

	commit(intent: GenerationIntent, attempt: string) {
		const result = this.db
			.prepare(
				"UPDATE witness SET active=?, committed=?, pending=NULL, attempt=NULL WHERE singleton=1 AND authority=? AND active IS ? AND pending=? AND attempt=?",
			)
			.run(
				intent.to,
				intent.operationId,
				intent.authority,
				intent.from,
				intent.operationId,
				attempt,
			);
		if (result.changes === 0) this.verifyActive(intent);
	}

	isActive(intent: GenerationIntent) {
		const row = this.read();
		return (
			row.authority === intent.authority &&
			row.active === intent.to &&
			row.committed === intent.operationId &&
			row.pending === null
		);
	}
	verifyActive(intent: GenerationIntent) {
		assert.ok(this.isActive(intent), "stale deployment witness");
	}
}
