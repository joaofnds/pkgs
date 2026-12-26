import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { monitoredLines } from "../monitored-commands";
import { InspectedServer } from "../support/inspected-server";
import { connectionKindsSeen, misplacedCommands } from "./connection-kinds";
import { runContract } from "./run-contract";
import { SentCommands } from "./sent-commands";

describe("Redis connections while the contract runs", () => {
	let server: InspectedServer;

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterAll(() => server.disconnect());

	it("each carry only the commands of their kind", async () => {
		const sent = new SentCommands();

		const lines = await monitoredLines(server.client, runContract);
		const commands = lines.map((line) => sent.read(line));

		expect({
			misplaced: misplacedCommands(commands),
			kinds: connectionKindsSeen(commands),
		}).toEqual({
			misplaced: [],
			kinds: [
				"reading",
				"publishing",
				"deduplication",
				"control",
				"transaction",
			],
		});
	}, 300_000);
});
