const INSTANCE_ID = /^[0-9a-f]{16}$/;

export const INSTANCE_ID_FORM = "16 lowercase hexadecimal characters";

export function isInstanceId(value: unknown): value is string {
	return typeof value === "string" && INSTANCE_ID.test(value);
}
