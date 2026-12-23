import { SystemRandom, Topic } from "@joaofnds/flume";

const random = new SystemRandom();

export function uniqueTopic(): Topic {
	return new Topic(`orders.${random.id()}`);
}
