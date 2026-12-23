import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { functionsLongerThan } from "./functions-longer-than";

const MAX_LINES = 70;
const source = join(__dirname, "../src");

describe("contract kit source", () => {
	it(`keeps every function within ${MAX_LINES} lines`, () => {
		const files = [...new Bun.Glob("**/*.ts").scanSync({ cwd: source })];

		const tooLong = files
			.sort()
			.flatMap((file) => functionsLongerThan(MAX_LINES, join(source, file)));

		expect(tooLong).toEqual([]);
	});
});
