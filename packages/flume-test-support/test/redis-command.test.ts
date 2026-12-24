import { describe, expect, it } from "bun:test";
import { MalformedFrameError } from "../src/malformed-frame-error";
import { commandAt } from "../src/redis-command";

describe(commandAt, () => {
	it("reads a command's arguments and its length", () => {
		const bytes = Buffer.from("*2\r\n$3\r\nGET\r\n$1\r\nk\r\nrest");

		expect(commandAt(bytes)).toEqual({ length: 20, args: ["GET", "k"] });
	});

	describe("when the command is incomplete", () => {
		it("reads nothing", () => {
			expect(
				commandAt(Buffer.from("*2\r\n$3\r\nGET\r\n$1\r\n")),
			).toBeUndefined();
		});
	});

	describe("when its argument count is malformed", () => {
		it.each(["*x", "*-1", "*1.5"])("refuses a count of %s", (header) => {
			expect(() => commandAt(Buffer.from(`${header}\r\n`))).toThrow(
				expect.objectContaining({
					constructor: MalformedFrameError,
					line: header,
				}),
			);
		});
	});

	describe("when an argument's size is malformed", () => {
		it.each(["$x", "$-1", "$1.5"])("refuses a size of %s", (size) => {
			expect(() => commandAt(Buffer.from(`*1\r\n${size}\r\nk\r\n`))).toThrow(
				expect.objectContaining({
					constructor: MalformedFrameError,
					line: size,
				}),
			);
		});
	});
});
