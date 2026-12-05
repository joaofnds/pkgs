import { describe, expect, it } from "bun:test";
import {
	ConsumerNotification,
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamError,
} from "@nats-io/jetstream";
import {
	ClosedConnectionError,
	InvalidArgumentError,
	PermissionViolationError,
} from "@nats-io/transport-node";
import { classifyPullError, reportsMissingResource } from "./pull-failure";

async function* noticesOf(
	...notices: ConsumerNotification[]
): AsyncIterable<ConsumerNotification> {
	yield* notices;
}

describe(reportsMissingResource, () => {
	it.each<{ failure: string; notice: ConsumerNotification }>([
		{
			failure: "a deleted consumer",
			notice: { type: "consumer_deleted", code: 409, description: "" },
		},
		{
			failure: "a missing consumer",
			notice: { type: "consumer_not_found", name: "c", stream: "s", count: 1 },
		},
		{
			failure: "a missing stream",
			notice: { type: "stream_not_found", name: "s" },
		},
	])("reads $failure as a missing resource", async ({ notice }) => {
		const notices = noticesOf(
			{ type: "discard", messagesLeft: 1, bytesLeft: 0 },
			notice,
		);

		expect(await reportsMissingResource(notices)).toBe(true);
	});

	it.each<{ failure: string; notice: ConsumerNotification }>([
		{
			failure: "no JetStream server answering",
			notice: { type: "no_responders", code: 503 },
		},
		{
			failure: "heartbeats missed while the pull waited",
			notice: { type: "heartbeats_missed", count: 2 },
		},
		{
			failure: "a pull turned away over a server limit",
			notice: {
				type: "exceeded_limits",
				code: 409,
				description: "exceeded maxwaiting",
			},
		},
	])(
		"reads $failure as something a later pull can survive",
		async ({ notice }) => {
			expect(await reportsMissingResource(noticesOf(notice))).toBe(false);
		},
	);
});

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
			cause: new JetStreamError("exceeded maxwaiting"),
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
