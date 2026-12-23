import { expect } from "bun:test";
import { BrokerProfile } from "@joaofnds/flume-tck";
import {
	ConnectionKind,
	connectionKindsSeen,
	misplacedCommands,
} from "../command-placement/connection-kinds";
import { SentCommand, SentCommands } from "../command-placement/sent-commands";
import { MonitorRecording } from "../monitor-recording";

/** The profile's cases, each of which also fails when a command it made flume send ran on a connection that does not run that command's kind. */
export function checkingCommandPlacement(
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
