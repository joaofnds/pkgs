import { SystemClock } from "@joaofnds/flume";

import { NatsRetentionSweep } from "../../src/nats-retention-sweep";
import { JetStreamInspector } from "./jetstream-inspector";
import { purgeRefused } from "./purge-refused";
import { retentionSweepOver } from "./retention-sweep-over";

const systemClock = new SystemClock();

export function dyingAtItsPurge(
	inspector: JetStreamInspector,
	failure?: Error,
): NatsRetentionSweep {
	return retentionSweepOver(
		inspector.replacing({ manager: purgeRefused(inspector.manager, failure) }),
		systemClock,
	);
}
