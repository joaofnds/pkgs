import { afterAll, beforeAll, expect } from "bun:test";
import { BrokerProfile, brokerContractTests } from "@joaofnds/flume-tck";
import { createClient } from "redis";
import { brokerUrl } from "../broker-url";
import { MonitorRecording } from "../monitor-recording";
import { redis } from "../redis-profile";
import {
	ConnectionKind,
	connectionKindsSeen,
	misplacedCommands,
} from "./connection-kinds";
import { SentCommand, SentCommands } from "./sent-commands";

/** The profile's cases, each of which also fails when a command it made flume send ran on a connection doc-79 does not give that command's kind. */
function checkingCommandPlacement(
	profile: BrokerProfile,
	recording: MonitorRecording,
	kindsSeen: Set<ConnectionKind>,
): BrokerProfile {
	const sent = new SentCommands();

	return {
		...profile,
		name: `${profile.name}, each command on the connection of its kind,`,
		server: () => {
			const server = profile.server();
			return {
				...server,
				close: async () => {
					let commands: SentCommand[] = [];
					try {
						await server.close();
					} finally {
						const lines = await recording.take();
						commands = lines.map((line) => sent.read(line));
					}

					for (const kind of connectionKindsSeen(commands)) kindsSeen.add(kind);
					expect(misplacedCommands(commands)).toEqual([]);
				},
			};
		},
	};
}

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
