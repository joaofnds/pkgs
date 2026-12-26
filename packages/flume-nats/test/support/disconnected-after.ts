import { SystemClock } from "@joaofnds/flume";

import { NatsRetentionSweep } from "../../src/nats-retention-sweep";
import { JetStreamInspector } from "./jetstream-inspector";
import { retentionSweepOver } from "./retention-sweep-over";
import { writesRefusedAfter } from "./writes-refused-after";

const systemClock = new SystemClock();

export function disconnectedAfter(
	allowed: number,
	{
		inspector,
		failure,
	}: { readonly inspector: JetStreamInspector; readonly failure: Error },
): NatsRetentionSweep {
	return retentionSweepOver(
		inspector.replacing({
			client: writesRefusedAfter(inspector.client, { allowed, failure }),
		}),
		systemClock,
	);
}
