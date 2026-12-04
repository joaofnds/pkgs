import { describe, expect, it } from "bun:test";
import {
	Dispatcher,
	InvalidFlumeConfigurationError,
	JsonCodec,
	PublishWindow,
} from "../index";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";

function dispatcherWith(admission, publishWindow) {
	const clock = new FakeClock();
	return () =>
		new Dispatcher(
			{ publishWindow: publishWindow?.(clock), publish: async () => {} },
			new JsonCodec(),
			clock,
			new FakeRandom(),
			new FakeProbe(),
			{ producer: "billing", admission },
		);
}

const sharedWindow = (clock) => new PublishWindow(clock);

describe(Dispatcher, () => {
	describe("under a JavaScript host", () => {
		it.each([
			["null", null, undefined, "admission"],
			["false", false, undefined, "admission"],
			["a timeout", { timeoutMs: 100 }, undefined, "admission.timeoutMs"],
			["null beside a shared window", null, sharedWindow, "admission"],
			["false beside a shared window", false, sharedWindow, "admission"],
			[
				"a timeout beside a shared window",
				{ timeoutMs: 100 },
				sharedWindow,
				"admission.timeoutMs",
			],
		])("refuses %s as its admission", (_, admission, publishWindow, field) => {
			const construct = dispatcherWith(admission, publishWindow);

			expect(construct).toThrow(
				expect.objectContaining({
					constructor: InvalidFlumeConfigurationError,
					field,
				}),
			);
		});
	});
});
