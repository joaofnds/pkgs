import { describe, expect, it } from "bun:test";
import {
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { ErrorReply, SocketClosedUnexpectedlyError } from "redis";
import { topologyRead, topologyWrite } from "./topology-refusal";

const READY = { isReady: true };
const DOWN = { isReady: false };

const CLEARS_BY_ITSELF = [
	"LOADING Redis is loading the dataset in memory",
	"BUSY Redis is busy running a script.",
	"MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to 'no'.",
	"READONLY You can't write against a read only replica.",
	"NOREPLICAS Not enough good replicas to write.",
	"MISCONF Redis is configured to save RDB snapshots, but it's currently unable to persist to disk.",
];
const NOPERM = "NOPERM this user has no permissions to run the command";
const OOM = "OOM command not allowed when used memory > 'maxmemory'.";

describe(topologyRead, () => {
	it("resolves with what the read gives", async () => {
		expect(await topologyRead(READY, async () => "entry")).toBe("entry");
	});

	it.each([
		...CLEARS_BY_ITSELF.map((message) => ({ message, reason: "unavailable" })),
		{ message: NOPERM, reason: "permission" },
	])(
		"refuses the read as $reason for $message",
		async ({ message, reason }) => {
			const reply = new ErrorReply(message);

			const refusal = await rejectionOf(
				topologyRead(READY, () => Promise.reject(reply)),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason,
					cause: reply,
				}),
			);
		},
	);

	it("passes on the refusal of a write made within the read, though the connection is down", async () => {
		const refused = new TopologyWriteRefusedError("unavailable");

		const failure = await rejectionOf(
			topologyRead(DOWN, () => Promise.reject(refused)),
		);

		expect(failure).toBe(refused);
	});

	it("passes on a reply no code it knows names, though the connection is down", async () => {
		const reply = new ErrorReply("ERR an error no code names");

		const failure = await rejectionOf(
			topologyRead(DOWN, () => Promise.reject(reply)),
		);

		expect(failure).toBe(reply);
	});

	describe("when its connection breaks before the reply", () => {
		it("refuses the read as disconnected", async () => {
			const broke = new SocketClosedUnexpectedlyError();

			const refusal = await rejectionOf(
				topologyRead(DOWN, () => Promise.reject(broke)),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
					cause: broke,
				}),
			);
		});
	});
});

describe(topologyWrite, () => {
	it("resolves with what the write gives", async () => {
		expect(await topologyWrite(READY, async () => "stored")).toBe("stored");
	});

	it.each([
		...CLEARS_BY_ITSELF.map((message) => ({ message, reason: "unavailable" })),
		{ message: OOM, reason: "memory" },
		{ message: NOPERM, reason: "permission" },
	])(
		"refuses the write as $reason for $message",
		async ({ message, reason }) => {
			const reply = new ErrorReply(message);

			const refusal = await rejectionOf(
				topologyWrite(READY, () => Promise.reject(reply)),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason,
					cause: reply,
				}),
			);
		},
	);

	it("passes on a reply no code it knows names, though the connection is down", async () => {
		const reply = new ErrorReply("ERR an error no code names");

		const failure = await rejectionOf(
			topologyWrite(DOWN, () => Promise.reject(reply)),
		);

		expect(failure).toBe(reply);
	});

	describe("when its connection breaks before the reply", () => {
		it("refuses the write as unavailable", async () => {
			const broke = new SocketClosedUnexpectedlyError();

			const refusal = await rejectionOf(
				topologyWrite(DOWN, () => Promise.reject(broke)),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
					cause: broke,
				}),
			);
		});
	});
});
