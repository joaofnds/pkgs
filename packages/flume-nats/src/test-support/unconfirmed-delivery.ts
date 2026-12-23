import { SettlementUnconfirmedError } from "@joaofnds/flume";
import { SpyJetStreamDelivery } from "./spy-jet-stream-delivery";

export function unconfirmedDelivery(): SpyJetStreamDelivery {
	const delivery = new SpyJetStreamDelivery();

	delivery.answer = async () => {
		throw new SettlementUnconfirmedError();
	};

	return delivery;
}
