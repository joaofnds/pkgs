import { describe, expect, it } from "bun:test";

import {
	EmittedEvent,
	EventId,
	PublishRefusedError,
	PublishRejectedError,
	Topic,
} from "@joaofnds/flume";
import { ErrorReply } from "redis";

import { publishFailureOf } from "./publish-failure";

const event: EmittedEvent = {
	topic: new Topic("orders"),
	eventId: new EventId({ producer: "billing", value: "e-1" }),
};

describe(publishFailureOf, () => {
	it.each([
		"LOADING Redis is loading the dataset in memory",
		"BUSY Redis is busy running a script.",
		"MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to 'no'.",
		"READONLY You can't write against a read only replica.",
		"NOREPLICAS Not enough good replicas to write.",
		"MISCONF Redis is configured to save RDB snapshots, but it's currently unable to persist to disk.",
	])("refuses the emit as unavailable for %s", (message) => {
		const reply = new ErrorReply(message);

		expect(publishFailureOf(reply, event)).toEqual(
			expect.objectContaining({
				constructor: PublishRefusedError,
				reason: "unavailable",
				cause: reply,
			}),
		);
	});

	it.each([
		{ message: "NOPERM this user has no permissions", reason: "permission" },
		{ message: "WRONGTYPE Operation against a key", reason: "lost" },
	])("rejects the emit as $reason for $message", ({ message, reason }) => {
		expect(publishFailureOf(new ErrorReply(message), event)).toEqual(
			expect.objectContaining({ constructor: PublishRejectedError, reason }),
		);
	});

	it("refuses the emit as memory for an OOM reply", () => {
		expect(
			publishFailureOf(new ErrorReply("OOM command not allowed"), event),
		).toEqual(
			expect.objectContaining({
				constructor: PublishRefusedError,
				reason: "memory",
			}),
		);
	});

	it("passes on a reply no code it knows names", () => {
		const reply = new ErrorReply("ERR an error no code names");

		expect(publishFailureOf(reply, event)).toBe(reply);
	});
});
