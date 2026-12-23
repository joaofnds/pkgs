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
	reachedStreamLimit,
	streamIsMissing,
} from "./publish-failure";
import { lookupAnswering } from "./test-support/lookup-answering";

describe(foundNoStream, () => {
	it("reads a publish no stream answered as having found no stream", () => {
		const cause = new Error("jetstream is not enabled", {
			cause: new RequestError("request failed", {
				cause: new NoRespondersError("flume.orders"),
			}),
		});

		expect(foundNoStream(cause)).toBe(true);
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
	function storeFailed(description: string): JetStreamApiError {
		return new JetStreamApiError({
			err_code: 10077,
			code: 503,
			description,
		});
	}

	it.each([
		"maximum messages exceeded",
		"maximum bytes exceeded",
		"a description a later server words otherwise",
	])(
		"reads the store failure %p as the stream's limit reached",
		(description) => {
			expect(reachedStreamLimit(storeFailed(description))).toBe(true);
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

describe(streamIsMissing, () => {
	it("reads a stream the server reports not found as missing", async () => {
		const streams = lookupAnswering(() =>
			Promise.reject(
				new JetStreamApiError({
					err_code: JetStreamApiCodes.StreamNotFound,
					code: 404,
					description: "stream not found",
				}),
			),
		);

		expect(await streamIsMissing(streams, "flume__orders")).toBe(true);
	});

	it.each([
		{ outcome: "is found", info: () => Promise.resolve({}) },
		{
			outcome: "cannot be looked up",
			info: () => Promise.reject(new TimeoutError()),
		},
		{
			outcome: "is refused with another JetStream code",
			info: () =>
				Promise.reject(
					new JetStreamApiError({
						err_code: JetStreamApiCodes.ConsumerNotFound,
						code: 404,
						description: "consumer not found",
					}),
				),
		},
	])("reads a stream that $outcome as not missing", async ({ info }) => {
		expect(await streamIsMissing(lookupAnswering(info), "flume__orders")).toBe(
			false,
		);
	});

	it("looks up the stream it is given", async () => {
		const asked: string[] = [];
		const streams = {
			info: async (stream: string) => {
				asked.push(stream);
			},
		};

		await streamIsMissing(streams, "flume__orders");

		expect(asked).toEqual(["flume__orders"]);
	});
});
