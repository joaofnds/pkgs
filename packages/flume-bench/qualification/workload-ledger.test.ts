import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Envelope, EventId } from "@joaofnds/flume";
import { CutIngress } from "./workload-cut-ingress";
import { workloadFrame } from "./workload-frame";
import {
	failureType,
	Inputs,
	payload,
	sendWorkerReport,
} from "./workload-inputs";
import { offerPacing, WorkloadLedger } from "./workload-ledger";
import { measuredCutPacing } from "./workload-pacing";

test("attributes duplicate positions to the first confirmed effect and first client acknowledgement", () => {
	const ledger = new WorkloadLedger(["ship"]),
		effect = ledger.effects.get("ship");
	assert.ok(effect);
	const id = ledger.offer(1);
	ledger.outcome(id, 2, "confirmed");
	effect.commits.set(id, 3);
	effect.clientAck.set("1", 4);
	effect.clientAck.set("2", 20);

	ledger.observe(
		{
			records: 2,
			added: [
				{ id, position: "1", frameBytes: 64 },
				{ id, position: "2", frameBytes: 64 },
			],
			settledThrough: new Map([["ship", (pos: string) => pos === "1"]]),
			resources: {},
			parked: 0,
			replay: 0,
		},
		10,
	);
	ledger.observe(
		{
			records: 2,
			added: [],
			settledThrough: new Map([["ship", () => true]]),
			resources: {},
			parked: 0,
			replay: 0,
		},
		25,
	);

	const cohort = ledger.window(0, 5);
	assert.equal(cohort.settledInWindow, 0);
	assert.deepEqual(cohort.commitToClientAckMs, {
		n: 1,
		p50: 1,
		p95: 1,
		p99: 1,
	});
	assert.deepEqual(cohort.commitToOracleMs, { n: 1, p50: 7, p95: 7, p99: 7 });
	assert.equal(ledger.window(5, 15).settledInWindow, 1);
	assert.equal(ledger.window(15, 30).settledInWindow, 0);
});

test("reconciles an ambiguous ACK only against its own native position and durable host receipt", (t) => {
	const ledger = new WorkloadLedger(["ship", "audit"]),
		ship = ledger.effects.get("ship"),
		audit = ledger.effects.get("audit");
	assert.ok(ship && audit);
	const id = ledger.offer(1);
	ledger.outcome(id, 2, "confirmed");
	const pos = "100-0",
		other = "101-0";
	const unknown = {
		type: "unconfirmed" as const,
		position: pos,
		at: 4,
		count: 1,
		cause: "SettlementUnconfirmedError",
	};
	const positive = { type: "ack" as const, position: other, at: 8, count: 1 };
	const observe = (initial: boolean, settled: boolean) =>
		ledger.observe(
			{
				records: 2,
				added: initial
					? [pos, other].map((position) => ({ id, position, frameBytes: 64 }))
					: [],
				settledThrough: new Map([
					["ship", () => settled],
					["audit", () => true],
				]),
				resources: {},
				replay: 0,
				parked: 0,
			},
			10,
		);
	ship.recordClientOutcome(unknown, 0);
	ship.recordClientOutcome({ ...unknown, at: 5, count: 2 }, 0);
	audit.recordClientOutcome({ ...positive, position: pos }, 0);
	audit.recordClientOutcome(positive, 0);
	audit.commits.set(id, 3);
	observe(true, false);
	assert.equal(ledger.drained(), false);
	assert.equal(
		ledger.clientEvidence().ship.unconfirmedExamples[0].nativeConfirmed,
		false,
	);
	observe(false, true);
	assert.equal(ledger.drained(), false);
	ship.commits.set(id, 3);
	assert.equal(
		ledger.drained(),
		false,
		"one outcome cannot cover both native positions with the same event id",
	);
	assert.equal(
		ledger.window(0, 20).commitToClientAckMs.n,
		1,
		"only audit received a positive ACK",
	);
	ship.recordClientOutcome({ ...unknown, position: other }, 0);
	assert.equal(ledger.drained(), true);
	assert.equal(ledger.window(0, 20).commitToClientAckMs.n, 1);
	ship.recordClientOutcome(positive, 0);
	assert.equal(ledger.drained(), true);
	const proof = ledger.clientEvidence().ship;
	assert.equal(proof.unconfirmedAttempts, 3);
	assert.equal(proof.unconfirmedPositions, 2);
	assert.equal(proof.independentlySettledUnconfirmedPositions, 2);
	assert.equal(proof.confirmedPositions, 1);
	assert.equal(proof.bothOutcomes, 1);
	assert.deepEqual(proof.causes, { SettlementUnconfirmedError: 3 });
	assert.equal(ledger.window(0, 20).commitToClientAckMs.n, 2);
	const directory = mkdtempSync(join(tmpdir(), "workload-ledger-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "effects.db");
	using db = new DatabaseSync(path);
	db.exec("CREATE TABLE completed(id INTEGER PRIMARY KEY) STRICT");
	assert.throws(() => ledger.reconcile("ship", path));
	db.prepare("INSERT INTO completed VALUES (?)").run(id);
	ledger.reconcile("ship", path);
	ship.recordClientOutcome({ ...unknown, position: "102-0" }, 0);
	assert.throws(
		() => ledger.reconcile("ship", path),
		/must match native positions/,
	);
});

test("bounds settlement examples and forwards only known error types", () => {
	const ledger = new WorkloadLedger(["ship"]),
		ship = ledger.effects.get("ship");
	assert.ok(ship);
	const rows = Array.from({ length: 12 }, (_, index) => ({
		position: String(index + 1),
		id: index + 1,
		frameBytes: 16,
	}));
	for (const { position } of rows)
		ship.recordClientOutcome(
			{
				type: "unconfirmed",
				position,
				at: 1,
				count: 1,
				cause: failureType({
					name: "SettlementUnconfirmedError",
					message: "secret",
				}),
			},
			0,
		);
	ledger.observe(
		{
			records: 12,
			added: rows,
			settledThrough: new Map([["ship", () => false]]),
			resources: {},
			parked: 0,
			replay: 0,
		},
		2,
	);
	const proof = ledger.clientEvidence().ship;
	assert.equal(proof.unconfirmedAttempts, 12);
	assert.equal(proof.unresolvedObservedPositions, 12);
	assert.equal(proof.unconfirmedExamples.length, 8);
	assert.equal(proof.unresolvedExamples.length, 8);
	const outer = new Error("credential", {
		cause: Object.assign(new Error("private URL"), { name: "secret" }),
	});
	assert.equal(failureType(outer), "Error/Other");
	assert.equal(JSON.stringify(proof).includes("secret"), false);
});

test("measures recovery independently for each entitled effect", () => {
	const ledger = new WorkloadLedger(["ship", "audit"]);
	const ship = ledger.effects.get("ship");
	const audit = ledger.effects.get("audit");
	assert.ok(ship && audit);
	ship.commits.set(1, 2);
	ship.commits.set(2, 101);
	audit.commits.set(2, 100);
	ship.settled.set(1, 3);
	ship.settled.set(2, 102);
	assert.deepEqual(ledger.firstRecoveryMs(100), { ship: 2, audit: null });
	audit.settled.set(2, 60101);
	assert.deepEqual(ledger.firstRecoveryMs(100), { ship: 2, audit: 60001 });
});

test("counts an effect only once both SQL and native observations exist, and rejects an ACK before its commit", () => {
	const ledger = new WorkloadLedger(["ship"]);
	const e = ledger.effects.get("ship");
	assert.ok(e);
	const id = ledger.offer(1);
	ledger.outcome(id, 4, "confirmed");
	ledger.observe(
		{
			records: 1,
			added: [{ id, position: "1", frameBytes: 6 }],
			settledThrough: new Map([["ship", () => true]]),
			resources: {},
			parked: 0,
			replay: 0,
		},
		15,
	);
	e.recordCommit(id, 120, { replica: 0, errorMs: 4 });
	assert.deepEqual(ledger.firstRecoveryMs(0), { ship: 120 });
	assert.equal(ledger.window(0, 100).settledInWindow, 0);
	assert.equal(ledger.window(100, 200).settledInWindow, 1);
	assert.throws(
		() => e.validateNativeSettlement(id),
		/native settlement observed before host commit/,
	);
	e.recordClientOutcome({ type: "ack", position: "1", count: 1, at: 16 }, 0, {
		replica: 0,
		errorMs: 4,
	});
	assert.throws(
		() => ledger.window(0, 100),
		/positive client ACK before host commit/,
	);
});

test("allows the measured cross-replica skew but never applies it within one clock", () => {
	for (const [ackReplica, ackAt, allowed] of [
		[2, 97, true],
		[2, 94, false],
		[1, 99, false],
	] as const) {
		const ledger = new WorkloadLedger(["ship"]),
			e = ledger.effects.get("ship");
		assert.ok(e);
		const id = ledger.offer(90);
		ledger.outcome(id, 105, "confirmed");
		e.recordCommit(id, 100, { replica: 1, errorMs: 2 });
		e.recordClientOutcome(
			{ type: "ack", position: "1", count: 2, at: ackAt },
			0,
			{ replica: ackReplica, errorMs: 3 },
		);
		ledger.observe(
			{
				records: 1,
				added: [{ id, position: "1", frameBytes: 64 }],
				settledThrough: new Map([["ship", () => true]]),
				resources: {},
				parked: 0,
				replay: 0,
			},
			110,
		);
		if (allowed) {
			const sample = ledger.window(0, 120);
			assert.equal(sample.admittedToCommitMs.p50, -5);
			assert.equal(sample.commitToClientAckMs.p50, -3);
			assert.equal(sample.timingCohorts.commitsInWindow, 1);
		} else
			assert.throws(
				() => ledger.window(0, 120),
				/positive client ACK before host commit/,
			);
	}
});

test("observes a closed replica IPC channel before and during an attempted report", () => {
	const message = { type: "ready" } as const;
	let failures = 0;
	let disconnectedSends = 0;
	const lost = () => {
		failures++;
	};
	sendWorkerReport(
		{
			connected: false,
			send() {
				disconnectedSends++;
				return false;
			},
		},
		message,
		lost,
	);
	sendWorkerReport(
		{
			connected: true,
			send(_m, callback) {
				callback(new Error("channel closed"));
				return false;
			},
		},
		message,
		lost,
	);
	sendWorkerReport(
		{
			connected: true,
			send() {
				throw new Error("disconnected");
			},
		},
		message,
		lost,
	);
	sendWorkerReport(
		{
			connected: true,
			send(_m, callback) {
				callback(null);
				return false;
			},
		},
		message,
		lost,
	);
	assert.equal(disconnectedSends, 0);
	assert.equal(failures, 3);
});

test("measures transient ingress catch-up independently per phase", () => {
	const normal = Array.from({ length: 20 }, (_, i) => i * 10);
	assert.equal(offerPacing(normal, 0, 100, 20, 64).valid, true);
	const bunched = normal.map((t, i) => (i < 10 ? 90 : t));
	const invalid = offerPacing(bunched, 0, 100, 20, 64);
	assert.equal(invalid.valid, false);
	assert.equal(invalid.maxOffersInInterval, 10);
	assert.equal(invalid.maxLagMs, 90);
	assert.equal(invalid.lateByInterval, 9);
	assert.equal(invalid.omitted, 0);
	assert.equal(offerPacing(normal.slice(0, -1), 0, 100, 20, 64).omitted, 1);
	assert.equal(
		offerPacing([...normal.slice(0, -1), 200], 0, 100, 20, 64).outsideWindow,
		1,
	);
	assert.equal(
		offerPacing(
			normal.map((t) => t + 1000),
			1000,
			100,
			20,
			64,
		).valid,
		true,
	);
});
for (const [kind, small, sizeCounts, durations] of [
	["jobs", 1024, [85, 14, 1], [20, 50, 200]],
	["events", 512, [90, 9, 1], [5, 20, 100]],
] as const) {
	test(`reproduces exact ${kind} size and duration counts in every seeded block of 100`, () => {
		const model = new Inputs(kind, 543);
		for (const offset of [0, 100, 89000]) {
			const outcomes = Array.from({ length: 100 }, (_, i) =>
				model.at(offset + i + 1),
			);
			assert.deepEqual(
				[small, 4096, 61440].map(
					(n) => outcomes.filter((o) => o.bytes === n).length,
				),
				sizeCounts,
			);
			assert.deepEqual(
				durations.map((n) => outcomes.filter((o) => o.ms === n).length),
				[90, 9, 1],
			);
			const other = new Inputs(kind, 543);
			assert.deepEqual(
				outcomes,
				Array.from({ length: 100 }, (_, i) => other.at(offset + i + 1)),
			);
		}
	});
}

test("rejects validly reencoded same-length workload payloads and distinguishes full native frames", () => {
	const inputs = new Inputs("jobs", 370067);
	const id = new EventId({ producer: "ingress", value: "1" });
	const body = payload(1, inputs.at(1).bytes);
	const frame = (payload: Uint8Array, timestamp: number) =>
		new Envelope({ id, dispatchedAt: new Date(timestamp), payload }).toBytes();
	const good = frame(body, 1);
	const tampered = Buffer.from(body);
	tampered[16] ^= 1;
	const wrong = frame(tampered, 1);
	assert.equal(good.length, wrong.length);
	assert.equal(Envelope.parse(wrong).id.value, "1");
	assert.throws(
		() => workloadFrame(wrong, inputs),
		/noncanonical workload payload/,
	);
	const first = workloadFrame(good, inputs);
	assert.deepEqual(workloadFrame(frame(body, 1), inputs), first);
	assert.notEqual(
		workloadFrame(frame(body, 2), inputs).frameSha256,
		first.frameSha256,
	);
});

test("counts elapsed cut-phase slots independently of offered ordinals and excludes subsequent sentinel", () => {
	const offsets = [0.1, 10, 20, 30];
	const valid = measuredCutPacing(offsets, 37, 100, 64);
	assert.equal(valid.valid, true);
	assert.equal(valid.catchUpLimit, 8);
	assert.equal(valid.issued, 4);
	assert.equal(measuredCutPacing(offsets, 47, 100, 64).omitted, 1);
	assert.equal(measuredCutPacing([...offsets, 9132], 37, 100, 64).valid, false);
	assert.equal(measuredCutPacing(Array(9).fill(1), 88, 100, 64).valid, false);
});

test("overdue cut ingress services timers and limits catch-up without erasing elapsed slots", async () => {
	const phase = new CutIngress(50);
	await delay(220);
	let timerServiced = false;
	const timer = delay(0).then(() => {
		timerServiced = true;
	});
	const starts: number[] = [];
	for (let n = 0; n < 9; n++) {
		assert.equal(await phase.next(), true);
		starts.push(phase.record());
	}
	assert.equal(timerServiced, true, "overdue offers starved the ready timer");
	assert.ok(
		starts[8] - starts[0] >= 20,
		"more than eight calls in one reference slot",
	);
	phase.stop();
	while (await phase.next()) phase.record();
	await timer;
	assert.throws(() => phase.report(64), /invalid cut ingress/);
});

test("delivers an inventory failure to the operator and disposes its host directory", async () => {
	const directory = mkdtempSync(join(tmpdir(), "flume-cut-cleanup-control-"));
	const inventoryFailure = new Error(
		"failover ingress exceeded bounded inventory",
	);
	try {
		await assert.rejects(
			async () => {
				await using cleanup = new AsyncDisposableStack();
				cleanup.defer(() =>
					rmSync(directory, { recursive: true, force: true }),
				);
				const timed = new CutIngress(100);
				const failure = new AbortController();
				const pumping = timed.pump(() => {
					throw inventoryFailure;
				}, failure);
				try {
					// The operator is still waiting on readiness when the pump runs out.
					await delay(10);
					failure.signal.throwIfAborted();
				} finally {
					timed.stop();
					await pumping;
				}
			},
			(error) => error === inventoryFailure,
		);
		assert.equal(existsSync(directory), false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
