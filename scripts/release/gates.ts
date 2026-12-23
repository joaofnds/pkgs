import assert from "node:assert/strict";

export const gates: readonly string[] = [];

export function requireGates(): void {
	assert.ok(gates.length > 0, "no qualification gate is defined");
}
