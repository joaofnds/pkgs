import { afterAll, beforeAll, expect } from "bun:test";
import { BrokerProfile, brokerContractTests } from "@joaofnds/flume-tck";
import { createClient } from "redis";
import { brokerUrl } from "../broker-url";
import { MonitorRecording } from "../monitor-recording";
import { redis } from "../redis-profile";
import { misplacedCommands } from "./connection-kinds";
import { SentCommands } from "./sent-commands";

/** The profile's cases, each of which also fails when a command it made flume send ran on a connection doc-79 does not give that command's kind. */
function checkingCommandPlacement(
	profile: BrokerProfile,
	recording: MonitorRecording,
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
					await server.close();

					const lines = await recording.take();
					const commands = lines.map((line) => sent.read(line));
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

beforeAll(async () => {
	await inspector.connect();
	await recording.start();
});

afterAll(() => {
	recording.stop();
	inspector.destroy();
});

brokerContractTests(checkingCommandPlacement(redis, recording));
