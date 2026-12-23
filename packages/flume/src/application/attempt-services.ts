import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { Random } from "../ports/random";
import { GuardedProbe } from "./guarded-probe";
import { ServerClock } from "./server-clock";

export interface AttemptServices {
	readonly codec: Codec;
	readonly clock: Clock;
	readonly serverClock: ServerClock;
	readonly probe: GuardedProbe;
	readonly random: Random;
}
