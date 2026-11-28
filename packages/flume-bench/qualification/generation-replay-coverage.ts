import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Envelope, isReplayId } from "@joaofnds/flume";

export function replayRecord(
	stream: string,
	consumer: string,
	position: string,
	replayId: string,
	bytes: Uint8Array,
) {
	assert.ok(
		isReplayId(replayId),
		"generation coverage unknown: invalid replay identity",
	);
	return {
		stream,
		consumer,
		position,
		replayId,
		eventId: Envelope.parse(bytes).id.key(),
		digest: createHash("sha256").update(bytes).digest("hex"),
	};
}
export type ReplayRecord = ReturnType<typeof replayRecord>;
export interface ReplaySnapshot {
	records: ReplayRecord[];
	pending: number;
	unread: number;
}
export class GenerationReplayReceipts {
	constructor(private readonly db: DatabaseSync) {
		db.exec(
			"CREATE TABLE IF NOT EXISTS replay_receipts(stream TEXT,consumer TEXT,position TEXT,replayId TEXT,eventId TEXT,digest TEXT,accounted INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(stream,consumer,position)) STRICT",
		);
	}
	accepted(row: ReplayRecord) {
		this.db
			.prepare(
				"INSERT INTO replay_receipts(stream,consumer,position,replayId,eventId,digest) VALUES(?,?,?,?,?,?)",
			)
			.run(
				row.stream,
				row.consumer,
				row.position,
				row.replayId,
				row.eventId,
				row.digest,
			);
	}
	requireRetained(stream: string, consumer: string, native: ReplayRecord[]) {
		const accepted = this.db
			.prepare(
				"SELECT position,replayId,eventId,digest FROM replay_receipts WHERE stream=? AND consumer=? LIMIT 257",
			)
			.all(stream, consumer);
		assert.ok(
			accepted.length <= 256,
			"generation coverage unknown: accepted replay inventory exceeds local limit",
		);
		for (const row of accepted)
			assert.ok(
				native.some(
					(r) =>
						r.position === row.position &&
						r.replayId === row.replayId &&
						r.eventId === row.eventId &&
						r.digest === row.digest,
				),
				"generation coverage gap: confirmed replay is missing or changed",
			);
	}
	account(row: ReplayRecord) {
		assert.equal(
			this.db
				.prepare(
					"UPDATE replay_receipts SET accounted=1 WHERE stream=? AND consumer=? AND position=? AND replayId=? AND eventId=? AND digest=?",
				)
				.run(
					row.stream,
					row.consumer,
					row.position,
					row.replayId,
					row.eventId,
					row.digest,
				).changes,
			1,
			"replay receipt differs from accepted position",
		);
	}

	has(row: ReplayRecord) {
		return Boolean(
			this.db
				.prepare(
					"SELECT 1 FROM replay_receipts WHERE accounted=1 AND stream=? AND consumer=? AND position=? AND replayId=? AND eventId=? AND digest=?",
				)
				.get(
					row.stream,
					row.consumer,
					row.position,
					row.replayId,
					row.eventId,
					row.digest,
				),
		);
	}
}
