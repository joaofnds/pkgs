import { SettlementUnconfirmedError } from "@joaofnds/flume";
import { SpyJetStreamDelivery } from "./spy-jet-stream-delivery";

export function unconfirmedDelivery(): SpyJetStreamDelivery {
	const delivery = new SpyJetStreamDelivery();

	delivery.answerWith(() => Promise.reject(new SettlementUnconfirmedError()));

	return delivery;
}
