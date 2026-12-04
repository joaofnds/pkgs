import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

const INSTANCE_ID = /^[0-9a-f]{16}$/;

export const INSTANCE_ID_BYTES = 8;

export const INSTANCE_ID_FORM = "16 lowercase hexadecimal characters";

export function isInstanceId(value: unknown): value is string {
	return typeof value === "string" && INSTANCE_ID.test(value);
}

export function instanceIdFrom(bytes: Uint8Array): string {
	if (bytes.length !== INSTANCE_ID_BYTES)
		throw new InvalidFlumeConfigurationError({
			field: "random.bytes",
			requirement: `${INSTANCE_ID_BYTES} bytes when asked for ${INSTANCE_ID_BYTES}`,
		});

	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}
