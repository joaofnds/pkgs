import { Topic } from "@joaofnds/flume";
import { Broker } from "@joaofnds/flume/adapter";

import { ConsumerGroup } from "./consumer-group";
import { publishEach } from "./publish-each";

export async function abandonDelivery(
	broker: Broker,
	topic: Topic,
	group: ConsumerGroup,
): Promise<string> {
	await publishEach(broker, topic, ["abandoned"]);
	return group.readAndLeaveIdle();
}
