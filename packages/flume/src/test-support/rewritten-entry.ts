import { TopologyEntryAddress } from "../ports/topology-store";
import { FakeServer } from "../testing/fake-server";

interface StoredFields {
	readonly settings: Record<string, unknown>;
}

export function rewrittenEntry(
	server: FakeServer,
	address: TopologyEntryAddress,
	change: {
		readonly version?: number;
		readonly settings?: Record<string, unknown>;
	},
): Uint8Array {
	const stored = server.state.readEntry(address);
	if (stored.kind === "absent") throw new Error("no entry to rewrite");

	const entry: StoredFields = JSON.parse(
		new TextDecoder().decode(stored.bytes),
	);
	const bytes = new TextEncoder().encode(
		JSON.stringify({
			...entry,
			...change,
			settings: { ...entry.settings, ...change.settings },
		}),
	);

	server.state.replaceEntry(address, { current: stored.bytes, next: bytes });

	return bytes;
}
