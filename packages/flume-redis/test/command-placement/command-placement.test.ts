import { afterAll, beforeAll, expect } from "bun:test";
import { brokerContractTests } from "@joaofnds/flume-tck";
import { createClient } from "redis";
import { brokerUrl } from "../broker-url";
import { MonitorRecording } from "../monitor-recording";
import { redis } from "../redis-profile";
import { checkingCommandPlacement } from "../support/checking-command-placement";
import { ConnectionKind } from "./connection-kinds";

const inspector: ReturnType<typeof createClient> = createClient({
	url: brokerUrl(),
});
const recording = new MonitorRecording(inspector);
const kindsSeen = new Set<ConnectionKind>();

beforeAll(async () => {
	await inspector.connect();
	await recording.start();
});

afterAll(() => {
	recording.stop();
	inspector.destroy();

	expect([...kindsSeen].sort()).toEqual([
		"control",
		"deduplication",
		"publishing",
		"reading",
		"transaction",
	]);
});

brokerContractTests(checkingCommandPlacement(redis, recording, kindsSeen));
