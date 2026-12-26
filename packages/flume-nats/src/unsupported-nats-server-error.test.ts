import { describe, expect, it } from "bun:test";

import { UnsupportedNatsServerError } from "./unsupported-nats-server-error";

describe(UnsupportedNatsServerError, () => {
	it.each([
		{
			problem: "older" as const,
			version: "2.12.14",
			message: "NATS 2.12.14 is older than the 2.12.15 flume needs",
		},
		{
			problem: "unreadable" as const,
			version: "unstable",
			message:
				'the NATS server reports version "unstable", which is not a release number, so flume cannot tell whether it is 2.12.15 or later',
		},
		{
			problem: "loses-streams" as const,
			version: "2.14.4",
			message:
				"NATS 2.14.4 can lose a topic in a cluster, so its servers need a later release",
		},
	])(
		"says what is wrong with a version that is $problem",
		({ problem, version, message }) => {
			expect(new UnsupportedNatsServerError({ version, problem }).message).toBe(
				message,
			);
		},
	);
});
