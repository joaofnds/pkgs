import { Envelope } from "../domain/envelope";
import { EventId } from "../index";

export function envelopeBytes(
	id: EventId,
	payload = Uint8Array.of(1, 2, 3),
): Uint8Array {
	return new Envelope({ id, dispatchedAt: new Date(7), payload }).toBytes();
}
