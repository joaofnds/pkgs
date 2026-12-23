import { describe, expect, it } from "bun:test";
import { Probe } from "./probe";

describe("Probe", () => {
	it("has the business events as its only members", () => {
		const members: Record<keyof Probe, true> = {
			published: true,
			publishFailed: true,
			handled: true,
			failed: true,
			parked: true,
			parkFailed: true,
			parkedExpired: true,
			dropped: true,
			gap: true,
			topologyDrift: true,
			topologyRereadFailed: true,
			readFailed: true,
			subscriptionEnded: true,
			ackFailed: true,
			handBackFailed: true,
			leaseExtensionFailed: true,
			sweepFailed: true,
		};

		expect(Object.keys(members)).toHaveLength(17);
	});
});
