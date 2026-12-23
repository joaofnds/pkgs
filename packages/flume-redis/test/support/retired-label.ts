import { Broker, Topic } from "@joaofnds/flume";
import { Declarer } from "@joaofnds/flume/testing";
import { declaration } from "./declaration";

export async function retiredLabel(
	broker: Broker,
	topic: Topic,
): Promise<Declarer> {
	const declarer = new Declarer(broker.topology);
	const declared = declaration(topic);

	await declarer.declare(declared);
	await declarer.retire(declared.subscriptions[0]);

	return declarer;
}
