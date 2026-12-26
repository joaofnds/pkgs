import { beforeEach, describe, expect, it } from "bun:test";

import { FakeTurns, nextTurn } from "@joaofnds/flume-test-support";

import { AcknowledgementBatch } from "./acknowledgement-batch";
import { acknowledgementOutcome } from "./test-support/acknowledgement-outcome";
import { ScriptedServer } from "./test-support/scripted-server";

describe(AcknowledgementBatch, () => {
	let server: ScriptedServer;
	let turns: FakeTurns;
	let batch: AcknowledgementBatch;

	beforeEach(() => {
		server = new ScriptedServer();
		turns = new FakeTurns();
		batch = new AcknowledgementBatch(server.send, turns);
	});

	it("sends the acknowledgements of a turn together once it ends", async () => {
		void batch.acknowledge("1-0");
		await nextTurn();
		void batch.acknowledge("2-0");
		const beforeItsEnd = Array.from(server.sent);

		turns.end();
		await nextTurn();

		expect([beforeItsEnd, server.sent]).toEqual([[], [["1-0", "2-0"]]]);
	});

	it("gathers the acknowledgements made while a batch is in flight into the next one", async () => {
		const first = batch.acknowledge("1-0");
		turns.end();
		await nextTurn();
		const later = [batch.acknowledge("2-0"), batch.acknowledge("3-0")];
		turns.end();
		await nextTurn();
		const whileInFlight = Array.from(server.sent);

		server.answer();
		await first;
		server.answer();
		await Promise.all(later);

		expect([whileInFlight, server.sent]).toEqual([
			[["1-0"]],
			[["1-0"], ["2-0", "3-0"]],
		]);
	});

	it("settles each acknowledgement with the outcome of its own batch", async () => {
		const first = acknowledgementOutcome(batch.acknowledge("1-0"));
		turns.end();
		await nextTurn();
		const second = acknowledgementOutcome(batch.acknowledge("2-0"));

		server.refuse(new Error("connection lost"));
		await first;
		server.answer();

		expect([await first, await second]).toEqual([
			"connection lost",
			"acknowledged",
		]);
	});

	it("sends an acknowledgement made after the last batch settled at the end of its own turn", async () => {
		const first = batch.acknowledge("1-0");
		turns.end();
		await nextTurn();
		server.answer();
		await first;
		void batch.acknowledge("2-0");
		await nextTurn();
		const beforeItsEnd = Array.from(server.sent);

		turns.end();
		await nextTurn();

		expect([beforeItsEnd, server.sent]).toEqual([
			[["1-0"]],
			[["1-0"], ["2-0"]],
		]);
	});
});
