import { Probe } from "../ports/probe";

export class ThrowingProbe implements Probe {
	readonly subscriptionWaiting = fail;
	readonly subscriptionEnded = fail;
	readonly topologyDrift = fail;
	readonly topologyRereadFailed = fail;
	readonly readFailed = fail;
	readonly sweepFailed = fail;
	readonly gap = fail;
	readonly parkedExpired = fail;
	readonly published = fail;
	readonly publishFailed = fail;
	readonly handled = fail;
	readonly failed = fail;
	readonly ackFailed = fail;
	readonly handBackFailed = fail;
	readonly leaseExtensionFailed = fail;
	readonly parked = fail;
	readonly dropped = fail;
	readonly parkFailed = fail;
}

function fail(): never {
	throw new Error("probe boom");
}
