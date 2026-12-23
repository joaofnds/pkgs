import assert from "node:assert/strict";

/** The checks a release's archives pass before they publish. */
export const gates: readonly string[] = [];

export function requireGates(): void {
	assert.ok(gates.length > 0, "no qualification gate is defined");
}
