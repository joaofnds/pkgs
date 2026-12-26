import { SettlementUnconfirmedError } from "@joaofnds/flume/adapter";

import { SpyJetStreamDelivery } from "./spy-jet-stream-delivery";

export function unconfirmedDelivery(): SpyJetStreamDelivery {
	const delivery = new SpyJetStreamDelivery();

	delivery.answerWith(() => Promise.reject(new SettlementUnconfirmedError()));

	return delivery;
}
