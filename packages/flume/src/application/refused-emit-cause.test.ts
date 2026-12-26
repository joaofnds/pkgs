import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { FrameTooLargeError } from "../domain/frame-too-large-error";
import { InvalidRecordEntryError } from "../domain/invalid-record-entry-error";
import { UnsupportedRecordVersionError } from "../domain/unsupported-record-version-error";
import { anError } from "../test-support/an-error";
import { oversizedPayload } from "../test-support/oversized-payload";
import { rejectionOf } from "../test-support/rejection-of";
import { topicAddress } from "../test-support/topic-address";
import { utf8Bytes } from "../test-support/utf8-bytes";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { Flume } from "./flume";

describe("the cause of a rejected emit", () => {
	let server: FakeServer;
	let flume: Flume;

	beforeEach(async () => {
		server = new FakeServer();
		flume = new Flume({
			namespace: "billing",
			broker: server.connect,
			clock: new FakeClock(),
			random: new FakeRandom(),
			probe: new FakeProbe(),
		});
		await flume.start();
	});

	afterEach(() => flume.stop());

	it("says what is wrong with a topic's record entry", async () => {
		server.state.createEntry(topicAddress("orders"), utf8Bytes("{"));

		const rejection = await rejectionOf(flume.emit("orders", "one"));

		expect(rejection).toHaveProperty(
			"cause",
			anError(InvalidRecordEntryError, { field: "encoding" }),
		);
	});

	it("says which version of a topic's record entry is unsupported", async () => {
		server.state.createEntry(
			topicAddress("orders"),
			utf8Bytes('{"version":99}'),
		);

		const rejection = await rejectionOf(flume.emit("orders", "one"));

		expect(rejection).toHaveProperty(
			"cause",
			anError(UnsupportedRecordVersionError, { version: 99 }),
		);
	});

	it("says how large a payload over the limit is", async () => {
		const payload = oversizedPayload();

		const rejection = await rejectionOf(flume.emitEncoded("orders", payload));

		expect(rejection).toHaveProperty(
			"cause",
			anError(FrameTooLargeError, { size: payload.byteLength }),
		);
	});
});
