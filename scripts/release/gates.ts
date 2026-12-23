import { requireThat } from "./require-that.ts";

export const gates: readonly string[] = [];

export function requireGates(): void {
	requireThat(gates.length > 0, "no qualification gate is defined");
}
