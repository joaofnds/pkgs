import { describe, expect, it } from "bun:test";

import * as adapter from "./adapter";
import * as adapterTesting from "./adapter-testing";
import * as service from "./index";
import * as testing from "./testing";

describe("entry points", () => {
	it("give every name one place to import it from", () => {
		const names = [service, testing, adapter, adapterTesting].flatMap((entry) =>
			Object.keys(entry),
		);

		expect(names).toEqual(Array.from(new Set(names)));
	});
});
