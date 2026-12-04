import { describe, expect, it } from "bun:test";
import {
	JetStreamError,
	JetStreamStatusError,
} from "@nats-io/jetstream/internal";
import { isUnansweredPull } from "./unanswered-pull";

describe(isUnansweredPull, () => {
	it.each([
		{
			failure: "no JetStream server answering",
			error: new JetStreamStatusError("no responders", 503),
		},
		{
			failure: "heartbeats missed while the pull waited",
			error: new JetStreamError("heartbeats missed"),
		},
	])("reads $failure as an unanswered pull", ({ error }) => {
		expect(isUnansweredPull(error)).toBe(true);
	});

	it.each([
		{
			failure: "a deleted consumer",
			error: new JetStreamStatusError("consumer deleted", 409),
		},
		{
			failure: "a bad request",
			error: new JetStreamStatusError("bad request", 400),
		},
		{ failure: "any other error", error: new Error("boom") },
	])("reads $failure as something else", ({ error }) => {
		expect(isUnansweredPull(error)).toBe(false);
	});
});
