import { Clock } from "./clock";
import { Random } from "./random";

export interface FlumeInstance {
	readonly id: string;
	readonly clock: Clock;
	readonly random: Random;
}
