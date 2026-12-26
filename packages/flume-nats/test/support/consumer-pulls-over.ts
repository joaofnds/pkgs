import { Clock } from "@joaofnds/flume";
import { NatsConnection } from "@nats-io/transport-node";

import { ConsumerPulls, PullKind } from "../../src/consumer-pulls";

export function consumerPullsOver(
	connection: NatsConnection,
	target: {
		readonly kind: PullKind;
		readonly subject: string;
		readonly clock: Clock;
	},
): ConsumerPulls {
	return new ConsumerPulls({
		connection,
		settlements: connection,
		...target,
		lookup: async () => undefined,
	});
}
