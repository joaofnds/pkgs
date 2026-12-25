import { FailoverControls } from "../src/failover-scenario";

export function settledAt(
	subscription: string,
	settled: () => readonly string[],
): FailoverControls["settledOnReplica"] {
	return async (destination) =>
		destination.subscription === subscription ? Array.from(settled()) : [];
}
