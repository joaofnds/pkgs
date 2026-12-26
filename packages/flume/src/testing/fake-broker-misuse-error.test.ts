import { describe, expect, it } from "bun:test";

import {
	FakeBrokerMisuse,
	FakeBrokerMisuseError,
} from "./fake-broker-misuse-error";

const MESSAGES: readonly (readonly [FakeBrokerMisuse, string])[] = [
	[
		"fresh-redelivery-count",
		"a redelivery counts from 2, and deliverFresh() makes the first delivery",
	],
	[
		"unregistered-consumer",
		"no consumer has read this subscription, so start its instance first",
	],
	[
		"stopped-consumer",
		"every consumer of this subscription has stopped, so deliver before you stop its instance",
	],
	[
		"unknown-position",
		"this subscription has no position, so start its instance first",
	],
	[
		"delivered-while-disconnected",
		"its connection is dropped, so call the function dropConnection() returned first",
	],
	[
		"instance-connected",
		"an instance with this id is already connected, so give the instances of one FakeServer one FakeRandom, and reset the server between tests",
	],
	[
		"instance-not-connected",
		"no instance with this id was given this server's connect as its broker",
	],
	[
		"closed-with-running-consumers",
		"a consumer still runs, so stop it before you close the broker",
	],
];

describe(FakeBrokerMisuseError, () => {
	it.each(MESSAGES)("says what to do about %s", (misuse, meaning) => {
		expect(new FakeBrokerMisuseError(misuse, "charge").message).toBe(
			`fake broker misused (${misuse}) for charge: ${meaning}`,
		);
	});
});
