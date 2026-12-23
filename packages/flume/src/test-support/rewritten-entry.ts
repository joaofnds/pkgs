import { TopologyEntryAddress } from "../ports/topology-store";
import { FakeServer } from "../testing/fake-server";

export function rewrittenEntry(
	server: FakeServer,
	address: TopologyEntryAddress,
	change: { version?: number; settings?: Record<string, unknown> },
): Uint8Array {
	const stored = server.readEntry(address);
	if (stored.kind === "absent") throw new Error("no entry to rewrite");

	const entry = JSON.parse(new TextDecoder().decode(stored.bytes));
	const bytes = new TextEncoder().encode(
		JSON.stringify({
			...entry,
			...change,
			settings: { ...entry.settings, ...change.settings },
		}),
	);

	server.replaceEntry(address, { current: stored.bytes, next: bytes });

	return bytes;
}
