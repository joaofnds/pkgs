import { Envelope } from "../domain/envelope";
import { type Bytes, EventId } from "../index";

export function envelopeBytes(
	id: EventId,
	payload: Bytes = Uint8Array.of(1, 2, 3),
	dispatchedAt = new Date(7),
): Uint8Array {
	return new Envelope({ id, dispatchedAt, payload }).toBytes();
}
