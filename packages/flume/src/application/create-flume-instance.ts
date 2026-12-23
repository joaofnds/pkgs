import { INSTANCE_ID_BYTES, instanceIdFrom } from "../domain/instance-id";
import { Clock } from "../ports/clock";
import { FlumeInstance } from "../ports/flume-instance";
import { Random } from "../ports/random";

export function createFlumeInstance(props: {
	readonly clock: Clock;
	readonly random: Random;
}): FlumeInstance {
	return Object.freeze({
		id: instanceIdFrom(props.random.bytes(INSTANCE_ID_BYTES)),
		clock: props.clock,
		random: props.random,
	});
}
