import { JsonCodec } from "@joaofnds/flume";
import { DeliveredMessage } from "@joaofnds/flume/adapter";

import { readLedgerPayload } from "../src/ledger-payload";

const codec = new JsonCodec();

export function keyOfMessage(message: DeliveredMessage): string {
	return readLedgerPayload(message.body, codec).ledgerKey;
}
