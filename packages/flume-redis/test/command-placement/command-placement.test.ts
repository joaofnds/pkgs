import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { brokerContractTests } from "@joaofnds/flume-tck";
import { createClient } from "redis";
import { brokerUrl } from "../broker-url";
import { MonitorRecording } from "../monitor-recording";
import { redis } from "../redis-profile";
import { connectionKindsSeen, misplacedCommands } from "./connection-kinds";
import { SentCommands } from "./sent-commands";

describe("Redis connections while the contract runs", () => {
	const inspector: ReturnType<typeof createClient> = createClient({
		url: brokerUrl(),
	});
	const recording = new MonitorRecording(inspector);

	beforeAll(async () => {
		await inspector.connect();
		await recording.start();
	});

	afterAll(() => {
		recording.stop();
		inspector.destroy();
	});

	brokerContractTests(redis);

	it("each carry only the commands of their kind", async () => {
		const sent = new SentCommands();
		const commands = (await recording.take()).map((line) => sent.read(line));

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
	});
});
