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
	foundNoStream,
	foundStreamGone,
	reachedStreamLimit,
} from "./publish-failure";
import { apiError } from "./test-support/api-error";
import { lookupAnswering } from "./test-support/lookup-answering";

const STORE_FAILED = 10077;

const unanswered = new Error("jetstream is not enabled", {
	cause: new RequestError("request failed", {
		cause: new NoRespondersError("flume.orders"),
	}),
});

describe(foundNoStream, () => {
	it("reads a publish no stream answered as having found no stream", () => {
		expect(foundNoStream(unanswered)).toBe(true);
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
		expect(foundNoStream(cause)).toBe(false);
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

describe(foundStreamGone, () => {
	it("reads a stream the server reports not found as gone", async () => {
		const streams = lookupAnswering(() =>
			Promise.reject(apiError(JetStreamApiCodes.StreamNotFound)),
		);

		expect(await foundStreamGone(unanswered, streams, "flume__orders")).toBe(
			true,
		);
	});

	it.each([
		{ outcome: "is found", info: () => Promise.resolve({}) },
		{
			outcome: "cannot be looked up",
			info: () => Promise.reject(new TimeoutError()),
		},
		{
			outcome: "is refused with another JetStream code",
			info: () => Promise.reject(apiError(JetStreamApiCodes.ConsumerNotFound)),
		},
	])("reads a stream that $outcome as not gone", async ({ info }) => {
		expect(
			await foundStreamGone(unanswered, lookupAnswering(info), "flume__orders"),
		).toBe(false);
	});

	it("looks up the stream it is given", async () => {
		const asked: string[] = [];
		const streams = {
			info: async (stream: string) => {
				asked.push(stream);
			},
		};

		await foundStreamGone(unanswered, streams, "flume__orders");

		expect(asked).toEqual(["flume__orders"]);
	});

	it("reads the stream of a publish that failed otherwise as not gone", async () => {
		const streams = lookupAnswering(() =>
			Promise.reject(apiError(JetStreamApiCodes.StreamNotFound)),
		);

		expect(
			await foundStreamGone(new TimeoutError(), streams, "flume__orders"),
		).toBe(false);
	});
});
