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

	it("observes what caused an error, down to the first cause", () => {
		const refused = new Error("connect ECONNREFUSED");
		const outage = new Error("card service unavailable", { cause: refused });

		expect(
			observeFailure(new Error("charge failed", { cause: outage })),
		).toMatchObject({
			message: "charge failed",
			cause: {
				message: "card service unavailable",
				cause: { message: "connect ECONNREFUSED", stack: refused.stack },
			},
		});
	});

	it("stops at the fourth cause of an error that is its own cause", () => {
		const circular = new Error("retried");
		circular.cause = circular;

		const observed = observeFailure(circular);

		expect(observed.cause?.cause?.cause?.cause?.message).toBe("retried");
		expect(observed.cause?.cause?.cause?.cause?.cause).toBeUndefined();
	});

	it("names every cause of an aggregate that has no message of its own", () => {
		const refusedEverywhere = new AggregateError([
			new Error("connect ECONNREFUSED ::1:6379"),
			"connect ECONNREFUSED 127.0.0.1:6379",
		]);

		expect(observeFailure(refusedEverywhere)).toMatchObject({
			name: "AggregateError",
			message:
				"connect ECONNREFUSED ::1:6379, connect ECONNREFUSED 127.0.0.1:6379",
		});
	});

	it("keeps an aggregate's own message", () => {
		const incomplete = new AggregateError([new Error("inner")], "two failed");

		expect(observeFailure(incomplete)).toMatchObject({ message: "two failed" });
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
			message: expect.not.stringContaining("unavailable"),
		});
	});

	it("observes a thrown object that cannot be written as a string", () => {
		expect(observeFailure(Object.create(null))).toEqual({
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
			get: () => {
				throw new Error("getter");
			},
		});

		expect(observeFailure(hostile)).toEqual({
			name: "ThrownValue",
			message: expect.not.stringContaining("unavailable"),
		});
	});

	it("freezes the observation", () => {
		expect(Object.isFrozen(observeFailure(new Error("x")))).toBe(true);
	});
});
