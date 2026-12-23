import { describe, expect, it } from "bun:test";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	NoRespondersError,
	PermissionViolationError,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";
import {
	deniedPermission,
	foundNoResponder,
	reachedStreamLimit,
} from "./publish-failure";

const STORE_FAILED = 10077;

const unanswered = new Error("jetstream is not enabled", {
	cause: new RequestError("request failed", {
		cause: new NoRespondersError("flume.orders"),
	}),
});

describe(foundNoResponder, () => {
	it("reads a publish no stream answered as having found no stream", () => {
		expect(foundNoResponder(unanswered)).toBe(true);
	});

	it.each([
		{
			failure: "a publish that timed out",
			cause: new Error("request failed", {
				cause: new RequestError("request failed", {
					cause: new TimeoutError(),
				}),
			}),
		},
		{ failure: "an unrecognised error", cause: new Error("unexpected") },
	])("reads $failure as not having found no stream", ({ cause }) => {
		expect(foundNoResponder(cause)).toBe(false);
	});
});

describe(reachedStreamLimit, () => {
	it.each([
		"maximum messages exceeded",
		"maximum bytes exceeded",
		"a description a later server words otherwise",
	])(
		"reads the store failure %p as the stream's limit reached",
		(description) => {
			const cause = new JetStreamApiError({
				err_code: STORE_FAILED,
				code: 503,
				description,
			});

			expect(reachedStreamLimit(cause)).toBe(true);
		},
	);

	it("reads another JetStream error as no limit reached", () => {
		const cause = new JetStreamApiError({
			err_code: JetStreamApiCodes.StreamNotFound,
			code: 404,
			description: "maximum messages exceeded",
		});

		expect(reachedStreamLimit(cause)).toBe(false);
	});
});

describe(deniedPermission, () => {
	it("reads a request the server refused for permission as denied", () => {
		const cause = new RequestError("request failed", {
			cause: new PermissionViolationError(
				'Permissions Violation for Publish to "flume.t.orders"',
				"publish",
				"flume.t.orders",
			),
		});

		expect(deniedPermission(cause)).toBe(true);
	});

	it.each([
		{
			failure: "a request no one answered",
			cause: new RequestError("request failed", {
				cause: new NoRespondersError("flume.t.orders"),
			}),
		},
		{ failure: "a timeout", cause: new TimeoutError() },
	])("reads $failure as not denied", ({ cause }) => {
		expect(deniedPermission(cause)).toBe(false);
	});
});
