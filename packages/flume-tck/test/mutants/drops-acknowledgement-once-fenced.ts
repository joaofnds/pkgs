import { altered, TappedBroker } from "@joaofnds/flume-test-support";
import { Broker, DeliveredMessage } from "@joaofnds/flume/adapter";

export function dropsAcknowledgementOnceFenced(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) => droppingItsAckOnceFenced(msg),
	});
}

function droppingItsAckOnceFenced(msg: DeliveredMessage): DeliveredMessage {
	let fenced = false;
	return altered(msg, {
		extend: async () => {
			const hold = await msg.extend();

			fenced ||= hold === "fenced";

			return hold;
		},
		ack: async () => {
			if (!fenced) await msg.ack();
		},
	});
}
