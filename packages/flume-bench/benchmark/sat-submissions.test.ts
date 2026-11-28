import assert from "node:assert/strict";
import { test } from "node:test";
import { SaturationSubmissions, submissionLedger } from "./sat-submissions";

test("a duplicate observed on another worker cannot replace a missing original", () => {
	const ledger = submissionLedger(2, 2);
	const producer = new SaturationSubmissions(ledger),
		one = new SaturationSubmissions(ledger),
		two = new SaturationSubmissions(ledger);
	const a = producer.submit(0, 64),
		b = producer.submit(0, 64),
		c = producer.submit(1, 64);
	assert.equal(a.length, 64);
	assert.equal(one.confirm(a), true);
	assert.equal(two.confirm(a), false);
	assert.equal(two.confirm(c), true);
	const unissued = Buffer.from(c);
	unissued.writeUInt32LE(1, 4);
	assert.throws(() => one.confirm(unissued), /unknown/);
	assert.throws(() => producer.submit(0, 64), /limit reached/);
	assert.equal(two.confirm(b), true);
});

test("swapped independent deliveries leave both originals unconfirmed", () => {
	const ledger = new SaturationSubmissions(submissionLedger(2, 1));
	const east = ledger.submit(0, 64),
		west = ledger.submit(1, 64);
	assert.throws(() => ledger.confirm(east, 1), /another independent topic/);
	assert.throws(() => ledger.confirm(west, 0), /another independent topic/);
	assert.equal(ledger.confirm(east, 0), true);
	assert.equal(ledger.confirm(west, 1), true);
});
