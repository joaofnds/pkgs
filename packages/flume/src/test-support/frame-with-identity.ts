import {
	FIXED_HEADER_BYTES,
	HEADER_LENGTH_OFFSET,
	ID_LENGTH_OFFSET,
	PRODUCER_LENGTH_OFFSET,
	VERSION,
} from "../domain/envelope-format";

export function frameWithIdentity({
	producer,
	value,
}: {
	readonly producer: string;
	readonly value: string;
}): Uint8Array {
	const encoder = new TextEncoder();
	const producerBytes = encoder.encode(producer);
	const valueBytes = encoder.encode(value);
	const headerLength =
		FIXED_HEADER_BYTES + producerBytes.length + valueBytes.length;
	const frame = new Uint8Array(headerLength);
	const view = new DataView(frame.buffer);

	view.setUint8(0, VERSION);
	view.setUint16(HEADER_LENGTH_OFFSET, headerLength);
	view.setUint16(PRODUCER_LENGTH_OFFSET, producerBytes.length);
	view.setUint16(ID_LENGTH_OFFSET, valueBytes.length);
	frame.set(producerBytes, FIXED_HEADER_BYTES);
	frame.set(valueBytes, FIXED_HEADER_BYTES + producerBytes.length);

	return frame;
}
