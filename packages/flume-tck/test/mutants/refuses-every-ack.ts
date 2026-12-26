import { altered, TappedBroker } from "@joaofnds/flume-test-support";
import { Broker, SettlementUnconfirmedError } from "@joaofnds/flume/adapter";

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
