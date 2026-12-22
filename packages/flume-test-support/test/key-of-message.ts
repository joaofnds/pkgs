import { DeliveredMessage, JsonCodec } from "@joaofnds/flume";
import { ledgerKeyIn } from "../src/ledger-key";

const codec = new JsonCodec();

/** The ledger key `message` carries. */
export function keyOfMessage(message: DeliveredMessage): string {
	return ledgerKeyIn(message.body, codec);
}
