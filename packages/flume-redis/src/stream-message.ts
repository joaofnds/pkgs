import { Bytes } from "@joaofnds/flume";
import { BrokerError } from "./broker-error";

export const PAYLOAD_FIELD = "payload";

export function idOf(id: Buffer | string): string {
	const value = id.toString();
	if (!/^(0|[1-9]\d{0,19})-(0|[1-9]\d{0,19})$/.test(value)) {
		throw new BrokerError("invalid Redis stream position");
	}
	return value;
}

export function bodyOf(message: Record<string, Buffer>): Bytes {
	const body = message[PAYLOAD_FIELD];
	if (body === undefined) {
		throw new BrokerError(
			`stream message is missing the "${PAYLOAD_FIELD}" field`,
		);
	}
	return body;
}
