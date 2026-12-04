import { INSTANCE_ID_BYTES, instanceIdFrom } from "../domain/instance-id";
import { Clock } from "./clock";
import { Random } from "./random";

export interface FlumeInstance {
	readonly id: string;
	readonly clock: Clock;
	readonly random: Random;
}

export function createFlumeInstance(props: {
	clock: Clock;
	random: Random;
}): FlumeInstance {
	return Object.freeze({
		id: instanceIdFrom(props.random.bytes(INSTANCE_ID_BYTES)),
		clock: props.clock,
		random: props.random,
	});
}
