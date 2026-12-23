import {
	Clock,
	FlumeInstance,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { createFlumeInstance } from "@joaofnds/flume/testing";

export function flumeInstance(clock: Clock = new SystemClock()): FlumeInstance {
	return createFlumeInstance({ clock, random: new SystemRandom() });
}
