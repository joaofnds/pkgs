import { InvalidNameError } from "./invalid-name-error";

export type NameKind = "topic" | "namespace" | "subscription";

const NAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
export const MAX_NAME_LENGTH: Readonly<Record<NameKind, number>> = {
	topic: 128,
	namespace: 64,
	subscription: 64,
};

export function validateName(
	value: unknown,
	kind: NameKind,
): asserts value is string {
	const maxLength = MAX_NAME_LENGTH[kind];
	if (
		typeof value !== "string" ||
		value.length > maxLength ||
		!NAME.test(value)
	)
		throw new InvalidNameError(kind, value, maxLength);
}
