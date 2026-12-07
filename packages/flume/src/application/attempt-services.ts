import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { Random } from "../ports/random";
import { GuardedProbe } from "./guarded-probe";
import { TopicRetention } from "./topic-retention";

export interface AttemptServices {
	readonly codec: Codec;
	readonly clock: Clock;
	readonly probe: GuardedProbe;
	readonly random: Random;
	readonly retention: TopicRetention;
}
