import { TopologyEntry } from "../adapter";
import { EntryRef } from "../application/entry-ref";
import { FakeServer } from "../testing/fake-server";

export function retireEntry(
	server: FakeServer,
	{ address, decode }: EntryRef<TopologyEntry>,
): void {
	const stored = server.readEntry(address);
	if (stored.kind === "absent") throw new Error("no entry to retire");

	server.replaceEntry(address, {
		current: stored.bytes,
		next: decode(stored.bytes).retire().encode(),
	});
}
