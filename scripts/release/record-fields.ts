import assert from "node:assert/strict";

export function record(value: unknown, name: string): object {
	assert.ok(
		typeof value === "object" && value !== null,
		`${name} is not a record`,
	);

	return value;
}

export function field(value: unknown, key: string): unknown {
	const holder = record(value, `the holder of ${key}`);
	assert.ok(Object.hasOwn(holder, key), `missing ${key}`);

	return Reflect.get(holder, key);
}

export function text(value: unknown, key: string): string {
	const found = field(value, key);
	assert.ok(typeof found === "string", `${key} is not text`);

	return found;
}

export function list(value: unknown, key: string): readonly unknown[] {
	const found = field(value, key);
	assert.ok(Array.isArray(found), `${key} is not a list`);

	return found;
}
