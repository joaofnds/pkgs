import { Clock, SystemClock, SystemRandom } from "@joaofnds/flume";
import { JetStreamSession } from "../../src/jetstream-session";
import { NatsRetentionSweep } from "../../src/nats-retention-sweep";

const random = new SystemRandom();

export function retentionSweepOver(
	session: JetStreamSession,
	clock: Clock = new SystemClock(),
): NatsRetentionSweep {
	return new NatsRetentionSweep(() => session, { clock, random });
}
