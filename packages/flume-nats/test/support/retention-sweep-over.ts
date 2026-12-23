import { Clock, SystemClock, SystemRandom } from "@joaofnds/flume";
import { NatsRetentionSweep } from "../../src/nats-retention-sweep";
import { JetStreamSession } from "../../src/nats-topology-store";

const random = new SystemRandom();

export function retentionSweepOver(
	session: JetStreamSession,
	clock: Clock = new SystemClock(),
): NatsRetentionSweep {
	return new NatsRetentionSweep(() => session, { clock, random });
}
