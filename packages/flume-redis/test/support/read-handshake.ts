import { SentCommands } from "../command-placement/sent-commands";
import { monitoredHandshake } from "./monitored-handshake";

export function readHandshake(
	sent: SentCommands,
	address: string,
	options?: { readonly name: string },
): void {
	for (const line of monitoredHandshake(address, options)) sent.read(line);
}
