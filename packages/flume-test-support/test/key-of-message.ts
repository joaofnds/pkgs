import { DeliveredMessage, JsonCodec } from "@joaofnds/flume";
import { readLedgerPayload } from "../src/ledger-payload";

const codec = new JsonCodec();

export function keyOfMessage(message: DeliveredMessage): string {
	return readLedgerPayload(message.body, codec).ledgerKey;
}
