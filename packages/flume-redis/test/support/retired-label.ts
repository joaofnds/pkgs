import { Topic } from "@joaofnds/flume";
import { Broker } from "@joaofnds/flume/adapter";
import { Declarer, Retirer } from "@joaofnds/flume/adapter/testing";

import { declaration } from "./declaration";

export async function retiredLabel(
	broker: Broker,
	topic: Topic,
): Promise<Retirer> {
	const retirer = new Retirer(broker.topology);
	const declared = declaration(topic);

	await new Declarer(broker.topology).declare(declared);
	await retirer.retire(declared.subscriptions[0]);

	return retirer;
}
