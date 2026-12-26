import { describe, expect, it } from "bun:test";

import { TopologyLostError } from "@joaofnds/flume";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	PermissionViolationError,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";

import { PublishUndecidedError } from "./publish-undecided-error";
import {
	deniedPermission,
	isLostWrite,
	maybeNoResponders,
	meetsAnotherWrite,
	reachedStreamLimit,
} from "./request-failures";
import { apiError } from "./test-support/api-error";
import { asJetStreamOff, noResponders } from "./test-support/no-responders";

const STORE_FAILED = 10077;

describe(maybeNoResponders, () => {
	const unanswered = noResponders("flume.orders");

	it("gives a request no server answered", () => {
		expect(maybeNoResponders(unanswered)).toBe(unanswered);
	});

	it("gives it out of the driver's report that JetStream is off", () => {
		expect(maybeNoResponders(asJetStreamOff(unanswered))).toBe(unanswered);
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
		{
			failure: "a repeat that found none while an earlier copy was undecided",
			cause: new PublishUndecidedError(asJetStreamOff(unanswered)),
		},
		{
			failure: "a refusal that already names it as its cause",
			cause: new TopologyLostError({ lost: ["messages"], cause: unanswered }),
		},
		{ failure: "an unrecognised error", cause: new Error("unexpected") },
	])("gives none for $failure", ({ cause }) => {
		expect(maybeNoResponders(cause)).toBeUndefined();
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
			cause: noResponders("flume.t.orders"),
		},
		{ failure: "a timeout", cause: new TimeoutError() },
	])("reads $failure as not denied", ({ cause }) => {
		expect(deniedPermission(cause)).toBe(false);
	});
});

describe(isLostWrite, () => {
	it.each([
		{ answer: "for a sequence another write took", code: 10071, lost: true },
		{ answer: "while another write is undecided", code: 10164, lost: false },
		{ answer: "for a full stream", code: 10077, lost: false },
	])("is $lost for error $code, $answer", ({ code, lost }) => {
		expect(isLostWrite(apiError(code))).toBe(lost);
	});
});

describe(meetsAnotherWrite, () => {
	it.each([
		{ answer: "for a sequence another write took", code: 10071, meets: true },
		{ answer: "while another write is undecided", code: 10164, meets: true },
		{ answer: "for a full stream", code: 10077, meets: false },
	])("is $meets for error $code, $answer", ({ code, meets }) => {
		expect(meetsAnotherWrite(apiError(code))).toBe(meets);
	});
});
