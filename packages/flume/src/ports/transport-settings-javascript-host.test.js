import { describe, expect, it } from "bun:test";
import {
	InvalidFlumeConfigurationError,
	PublishWindow,
	TransportSettings,
} from "../index";
import { FakeClock } from "../testing/fake-clock";

function refusalAt(field) {
	return expect.objectContaining({
		constructor: InvalidFlumeConfigurationError,
		field,
	});
}

describe(TransportSettings, () => {
	describe("under a JavaScript host", () => {
		it.each([
			["false", false, "transport"],
			["null", null, "transport"],
			["an array", [], "transport"],
			["a date", new Date(0), "transport"],
			["an unknown operation", { retry: {} }, "transport.retry"],
			["a null operation", { publish: null }, "transport.publish"],
			["a string operation", { settlement: "5s" }, "transport.settlement"],
			[
				"an inherited field",
				{ publish: Object.create({ maxCount: 7 }) },
				"transport.publish",
			],
			[
				"a field the operation lacks",
				{ settlement: { maxBytes: 99 } },
				"transport.settlement.maxBytes",
			],
			[
				"an unknown field",
				{ publish: { deadlineMs: 99 } },
				"transport.publish.deadlineMs",
			],
			[
				"a null publish count",
				{ publish: { maxCount: null } },
				"transport.publish.maxCount",
			],
			[
				"a null publish budget",
				{ publish: { maxBytes: null } },
				"transport.publish.maxBytes",
			],
			[
				"a null publish timeout",
				{ publish: { timeoutMs: null } },
				"transport.publish.timeoutMs",
			],
			[
				"a null settlement count",
				{ settlement: { maxCount: null } },
				"transport.settlement.maxCount",
			],
			[
				"a null settlement timeout",
				{ settlement: { timeoutMs: null } },
				"transport.settlement.timeoutMs",
			],
			[
				"a string count",
				{ publish: { maxCount: "20" } },
				"transport.publish.maxCount",
			],
			[
				"an infinite timeout",
				{ settlement: { timeoutMs: Number.POSITIVE_INFINITY } },
				"transport.settlement.timeoutMs",
			],
			[
				"a field whose getter throws",
				{
					publish: {
						get timeoutMs() {
							throw Error("secret");
						},
					},
				},
				"transport.publish.timeoutMs",
			],
		])("refuses %s at its path", (_, options, field) => {
			expect(() => new TransportSettings(options)).toThrow(refusalAt(field));
		});

		it("refuses a null count in a standalone publish window", () => {
			expect(
				() => new PublishWindow(new FakeClock(), { maxCount: null }),
			).toThrow(refusalAt("admission.maxCount"));
		});
	});
});
