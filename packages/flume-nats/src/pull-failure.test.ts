import { describe, expect, it } from "bun:test";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	ClosedConnectionError,
	InvalidArgumentError,
	PermissionViolationError,
} from "@nats-io/transport-node";
import { classifyPullError } from "./pull-failure";
import { PullStatusError } from "./pull-status-error";

describe(classifyPullError, () => {
	it.each([
		{
			failure: "a denied pull",
			cause: new PermissionViolationError(
				"Permissions Violation for Subscription",
				"subscription",
				"_INBOX.x",
			),
			ending: "failed",
		},
		{
			failure: "a closed connection",
			cause: new ClosedConnectionError(),
			ending: "failed",
		},
		{
			failure: "a pull the client refuses for its arguments",
			cause: InvalidArgumentError.format("expires", "must be at least 1000ms"),
			ending: "failed",
		},
		{
			failure: "a missing consumer",
			cause: new JetStreamApiError({
				err_code: JetStreamApiCodes.ConsumerNotFound,
				code: 404,
				description: "consumer not found",
			}),
			ending: "lost",
		},
		{
			failure: "a missing stream",
			cause: new JetStreamApiError({
				err_code: JetStreamApiCodes.StreamNotFound,
				code: 404,
				description: "stream not found",
			}),
			ending: "lost",
		},
		{
			failure: "a pull turned away over a server limit",
			cause: new PullStatusError(409, "Exceeded MaxWaiting"),
			ending: "transient",
		},
		{
			failure: "a JetStream API error a later call can survive",
			cause: new JetStreamApiError({
				err_code: JetStreamApiCodes.NoMessageFound,
				code: 404,
				description: "no message found",
			}),
			ending: "transient",
		},
		{
			failure: "an unrecognised error",
			cause: new Error("unexpected"),
			ending: "transient",
		},
	])("reads $failure as $ending", ({ cause, ending }) => {
		expect(classifyPullError(cause)).toBe(ending);
	});
});
