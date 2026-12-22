import { describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";
import { observeFailure } from "./observe-failure";

describe(observeFailure, () => {
	it("observes an error's name, message and stack", () => {
		const error = new TypeError("socket closed");

		expect(observeFailure(error)).toEqual({
			name: "TypeError",
			message: "socket closed",
			stack: error.stack,
		});
	});

	it("observes an error that has no stack", () => {
		const error = new TypeError("socket closed");
		error.stack = undefined;

		expect(observeFailure(error)).toStrictEqual({
			name: "TypeError",
			message: "socket closed",
		});
	});

	it("observes an error from another realm", () => {
		const foreign = runInNewContext("new RangeError('out of range')");

		expect(observeFailure(foreign)).toMatchObject({
			name: "RangeError",
			message: "out of range",
		});
	});

	it("keeps an object shaped like an error outside the observation", () => {
		expect(observeFailure({ name: "Fault", message: "unavailable" })).toEqual({
			name: "ThrownValue",
			message: "Non-Error object thrown",
		});
	});

	it("keeps a thrown string as the message", () => {
		expect(observeFailure("storage unavailable")).toEqual({
			name: "ThrownValue",
			message: "storage unavailable",
		});
	});

	it("observes an error whose name cannot be read without throwing", () => {
		const hostile = new Error("unavailable");
		Object.defineProperty(hostile, "name", {
			get() {
				throw new Error("getter");
			},
		});

		expect(observeFailure(hostile)).toEqual({
			name: "ThrownValue",
			message: "Unreadable Error thrown",
		});
	});

	it("freezes the observation", () => {
		expect(Object.isFrozen(observeFailure(new Error("x")))).toBe(true);
	});
});
