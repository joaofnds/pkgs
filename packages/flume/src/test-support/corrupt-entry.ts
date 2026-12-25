import { TopologyEntryAddress } from "../ports/topology-store";
import { FakeServer } from "../testing/fake-server";
import { utf8Bytes } from "./utf8-bytes";

export function corruptEntry(
	server: FakeServer,
	address: TopologyEntryAddress,
): void {
	const stored = server.state.readEntry(address);
	if (stored.kind === "absent") throw new Error("no entry to corrupt");

	server.state.replaceEntry(address, {
		current: stored.bytes,
		next: utf8Bytes("{"),
	});
}
