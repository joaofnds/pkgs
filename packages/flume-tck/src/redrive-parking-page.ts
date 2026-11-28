import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Topic } from "@joaofnds/flume";
import {
	ParkingOperator,
	type ParkingTransport,
	ReplayIntentStore,
} from "@joaofnds/flume/operator";

export async function redriveParkingPage(
	transport: ParkingTransport,
	parking: Topic,
) {
	const dir = await mkdtemp(join(tmpdir(), "flume-tck-replay-"));
	try {
		const store = ReplayIntentStore.open(dir);
		const operator = new ParkingOperator(transport, store);
		const page = await operator.list(parking);
		let redriven = 0;
		let skipped = 0;
		for (const entry of page.entries) {
			if (entry.status !== "ready") {
				skipped++;
				continue;
			}
			const intent = await operator.accept(
				parking,
				entry.event,
				operator.newRequestId(),
			);
			await operator.relay(parking, intent.id);
			if (store.get(intent.id)?.state !== "confirmed")
				throw new Error("replay publish did not confirm");
			redriven++;
		}
		return { redriven, skipped };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
