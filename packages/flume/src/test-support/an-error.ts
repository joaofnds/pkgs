import { expect } from "bun:test";

export function anError<E extends Error>(
	type: abstract new (...args: never[]) => E,
	fields: Partial<E> = {},
): E {
	return expect.objectContaining({ constructor: type, ...fields });
}
