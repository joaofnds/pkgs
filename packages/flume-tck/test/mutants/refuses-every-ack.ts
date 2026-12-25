import { Broker, SettlementUnconfirmedError } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function refusesEveryAck(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) =>
			altered(msg, {
				ack: async () => {
					throw new SettlementUnconfirmedError();
				},
			}),
	});
}
