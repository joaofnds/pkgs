import { describe, expect, it } from "bun:test";
import { UnsupportedNatsServerError } from "./unsupported-nats-server-error";

describe(UnsupportedNatsServerError, () => {
	it("says which version the server runs and which it needs", () => {
		expect(new UnsupportedNatsServerError("2.12.2").message).toBe(
			'the NATS server runs version "2.12.2", and flume needs 2.12.3 or later',
		);
	});
});
