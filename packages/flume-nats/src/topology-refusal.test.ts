import { describe, expect, it } from "bun:test";
import {
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import {
	ClosedConnectionError,
	PermissionViolationError,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";
import { ConsumerListIncompleteError } from "./consumer-list-incomplete-error";
import { PublishUndecidedError } from "./publish-undecided-error";
import { apiError } from "./test-support/api-error";
import { topologyRead, topologyWrite } from "./topology-refusal";

const UP = { connected: true };
const DOWN = { connected: false };

const CLEARS_BY_ITSELF = [
	{ cause: "a request left unanswered", failure: new TimeoutError() },
	{ cause: "a cluster that elects a leader", failure: apiError(10008) },
	{
		cause: "a server that left some of the consumers out",
		failure: new ConsumerListIncompleteError("flume__orders", ["n1"]),
	},
	{
		cause: "a move no repeat could settle",
		failure: new PublishUndecidedError(apiError(10158)),
	},
	{ cause: "an account at its limits", failure: apiError(10002) },
	{ cause: "a server short of resources", failure: apiError(10023) },
	{ cause: "a stream at its consumer limit", failure: apiError(10026) },
	{ cause: "a server short of storage", failure: apiError(10047) },
];
const CUT_OFF = [
	{
		cause: "a request in flight as its connection closed",
		failure: new RequestError("connection closed"),
	},
	{
		cause: "a request made after its connection closed",
		failure: new ClosedConnectionError(),
	},
];
const DENIED = new RequestError("request failed", {
	cause: new PermissionViolationError(
		"permission denied",
		"publish",
		"$JS.API.STREAM.INFO.flume__orders",
	),
});

describe(topologyRead, () => {
	it("resolves with what the read gives", async () => {
		expect(await topologyRead(UP, async () => "entry")).toBe("entry");
	});

	it("refuses the read as disconnected without asking while the connection is down", async () => {
		let asked = false;

		const refusal = await rejectionOf(
			topologyRead(DOWN, async () => {
				asked = true;
			}),
		);

		expect({ refusal, asked }).toEqual({
			refusal: expect.objectContaining({
				constructor: TopologyReadRefusedError,
				reason: "disconnected",
			}),
			asked: false,
		});
	});

	it.each([
		...CLEARS_BY_ITSELF.map((row) => ({ ...row, reason: "unavailable" })),
		{ cause: "a denied request", failure: DENIED, reason: "permission" },
	])("refuses the read as $reason for $cause", async ({ failure, reason }) => {
		const refusal = await rejectionOf(
			topologyRead(UP, () => Promise.reject(failure)),
		);

		expect(refusal).toEqual(
			expect.objectContaining({
				constructor: TopologyReadRefusedError,
				reason,
				cause: failure,
			}),
		);
	});

	it.each([
		{
			failed: "the refusal of a write made within the read",
			failure: new TopologyWriteRefusedError("unavailable"),
		},
		{
			failed: "an answer no code it knows names",
			failure: apiError(JetStreamApiCodes.StreamNotFound),
		},
	])("passes on $failed", async ({ failure }) => {
		expect(
			await rejectionOf(topologyRead(UP, () => Promise.reject(failure))),
		).toBe(failure);
	});

	describe("when its connection breaks before the reply", () => {
		it.each([
			{ cause: "a request left unanswered", failure: new TimeoutError() },
			...CUT_OFF,
		])("refuses the read as disconnected for $cause", async ({ failure }) => {
			const connection = { connected: true };

			const refusal = await rejectionOf(
				topologyRead(connection, async () => {
					connection.connected = false;
					throw failure;
				}),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
					cause: failure,
				}),
			);
		});
	});
});

describe(topologyWrite, () => {
	it("resolves with what the write gives", async () => {
		expect(await topologyWrite(async () => "stored")).toBe("stored");
	});

	it.each([
		...[...CLEARS_BY_ITSELF, ...CUT_OFF].map((row) => ({
			...row,
			reason: "unavailable",
		})),
		{
			cause: "a server short of memory",
			failure: apiError(10028),
			reason: "memory",
		},
		{ cause: "a denied request", failure: DENIED, reason: "permission" },
	])("refuses the write as $reason for $cause", async ({ failure, reason }) => {
		const refusal = await rejectionOf(
			topologyWrite(() => Promise.reject(failure)),
		);

		expect(refusal).toEqual(
			expect.objectContaining({
				constructor: TopologyWriteRefusedError,
				reason,
				cause: failure,
			}),
		);
	});

	it("passes on an answer no code it knows names", async () => {
		const failure = apiError(JetStreamApiCodes.StreamNotFound);

		expect(
			await rejectionOf(topologyWrite(() => Promise.reject(failure))),
		).toBe(failure);
	});
});
