import assert from "node:assert/strict";

export function requiredEnv(name: string): string {
	const value = process.env[name];
	assert.ok(value, `missing ${name}`);

	return value;
}
