import { TopologyEntry } from "../index";
import { TopologyEntryAddress } from "../ports/topology-store";
import { FakeServer } from "../testing/fake-server";

export function retireEntry(
	server: FakeServer,
	address: TopologyEntryAddress,
): void {
	const stored = server.readEntry(address);
	if (stored.kind === "absent") throw new Error("no entry to retire");

	const tombstone = TopologyEntry.decode(stored.bytes, address.kind).retire();

	server.replaceEntry(address, {
		current: stored.bytes,
		next: tombstone.encode(),
	});
}
