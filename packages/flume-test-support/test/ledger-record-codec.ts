import { Codec, JsonCodec } from "@joaofnds/flume";

/** A codec that encodes only the ledger's own records. */
export function ledgerRecordCodec(): Codec {
	const records = new JsonCodec();
	return {
		decode: (bytes) => records.decode(bytes),
		encodeInto(value, destination) {
			if (
				value === null ||
				typeof value !== "object" ||
				!("ledgerKey" in value)
			)
				throw new TypeError("Expected a ledger record");

			return records.encodeInto(value, destination);
		},
	};
}
