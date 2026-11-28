import { describe, expect, it } from "bun:test";
import {
	InvalidFlumeConfigurationError,
	PublishWindow,
	TransportOptions,
	TransportSettings,
} from "../index";

describe(TransportSettings, () => {
	it("reports the default value, unit and source of every operation limit", () => {
		const { effective } = new TransportSettings();
		expect(effective).toEqual({
			publish: {
				maxCount: { value: 64, unit: "operations", source: "default" },
				maxBytes: { value: 2097152, unit: "bytes", source: "default" },
				timeoutMs: { value: 5000, unit: "ms", source: "default" },
			},
			settlement: {
				maxCount: { value: 16, unit: "operations", source: "default" },
				timeoutMs: { value: 5000, unit: "ms", source: "default" },
			},
		});
		expect(Object.isFrozen(effective)).toBe(true);
		for (const operation of [effective.publish, effective.settlement]) {
			expect(Object.isFrozen(operation)).toBe(true);
			for (const limit of Object.values(operation))
				expect(Object.isFrozen(limit)).toBe(true);
		}
	});

	it("preserves a deliberate override equal to the default and inherits undefined fields", () => {
		const publish = { maxCount: 64, timeoutMs: undefined };
		const { effective } = new TransportSettings({ publish });
		publish.maxCount = 2;
		expect(effective.publish.maxCount).toEqual({
			value: 64,
			unit: "operations",
			source: "override",
		});
		expect(effective.publish.timeoutMs.source).toBe("default");
		expect(effective.settlement).toEqual(
			new TransportSettings().effective.settlement,
		);
	});

	it.each([
		[false, "transport"],
		[null, "transport"],
		[[], "transport"],
		[new Date(), "transport"],
		[{ retry: {} }, "transport.retry"],
		[{ publish: null }, "transport.publish"],
		[{ settlement: "5s" }, "transport.settlement"],
		[{ publish: Object.create({ maxCount: 7 }) }, "transport.publish"],
		[{ settlement: { maxBytes: 99 } }, "transport.settlement.maxBytes"],
		[{ publish: { deadlineMs: 99 } }, "transport.publish.deadlineMs"],
		[{ publish: { maxCount: null } }, "transport.publish.maxCount"],
		[{ publish: { maxBytes: null } }, "transport.publish.maxBytes"],
		[{ publish: { timeoutMs: null } }, "transport.publish.timeoutMs"],
		[{ settlement: { maxCount: null } }, "transport.settlement.maxCount"],
		[{ settlement: { timeoutMs: null } }, "transport.settlement.timeoutMs"],
		[{ publish: { maxCount: "20" } }, "transport.publish.maxCount"],
		[{ settlement: { timeoutMs: Infinity } }, "transport.settlement.timeoutMs"],
		[
			{
				publish: {
					get timeoutMs(): number {
						throw Error("secret");
					},
				},
			},
			"transport.publish.timeoutMs",
		],
	] as const)(
		"rejects an unsupported bag or field at its path",
		(input, field) => {
			let failure: unknown;
			try {
				new TransportSettings(input as TransportOptions);
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(InvalidFlumeConfigurationError);
			expect(failure).toMatchObject({ field });
		},
	);

	it("enforces the same count and byte boundaries in a standalone publish window", () => {
		expect(() => new PublishWindow({ maxBytes: 65535 })).toThrow(
			InvalidFlumeConfigurationError,
		);
		expect(
			() => new PublishWindow({ maxCount: null as unknown as number }),
		).toThrow(InvalidFlumeConfigurationError);
		expect(() => new PublishWindow({ timeoutMs: 10001 })).toThrow(
			InvalidFlumeConfigurationError,
		);
		const settings = new TransportSettings({
			publish: { maxCount: 128, maxBytes: 4194304, timeoutMs: 100 },
		});
		expect(new PublishWindow(settings).limits).toBe(settings.publish);
	});
});
