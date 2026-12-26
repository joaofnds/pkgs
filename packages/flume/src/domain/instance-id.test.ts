import { describe, expect, it } from "bun:test";

import { anError } from "../test-support/an-error";
import { instanceIdFrom, isInstanceId } from "./instance-id";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

describe(instanceIdFrom, () => {
	it("writes eight bytes as sixteen lowercase hexadecimal characters", () => {
		const id = instanceIdFrom(Uint8Array.of(0, 1, 10, 15, 16, 171, 254, 255));

		expect(id).toBe("00010a0f10abfeff");
	});

	it("writes an id that the instance id check accepts", () => {
		const id = instanceIdFrom(Uint8Array.of(0, 1, 10, 15, 16, 171, 254, 255));

		expect(isInstanceId(id)).toBe(true);
	});

	describe("when the random source gives another number of bytes", () => {
		it.each([7, 9])("refuses %p bytes, naming the random source", (count) => {
			expect(() => instanceIdFrom(new Uint8Array(count))).toThrow(
				anError(InvalidFlumeConfigurationError, { field: "random.bytes" }),
			);
		});
	});
});
