import { describe, expect, it } from "bun:test";
import {
	EffectiveTransportSettings,
	InvalidFlumeConfigurationError,
	PublishWindow,
	TransportSettings,
} from "../index";
import { FakeClock } from "../testing/fake-clock";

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
	});

	it.each([
		["the settings", (effective: EffectiveTransportSettings) => effective],
		[
			"the publish limits",
			(effective: EffectiveTransportSettings) => effective.publish,
		],
		[
			"the settlement limits",
			(effective: EffectiveTransportSettings) => effective.settlement,
		],
		[
			"a publish limit",
			(effective: EffectiveTransportSettings) => effective.publish.maxCount,
		],
		[
			"a settlement limit",
			(effective: EffectiveTransportSettings) => effective.settlement.timeoutMs,
		],
	])("freezes %s", (_, part) => {
		const { effective } = new TransportSettings();

		expect(Object.isFrozen(part(effective))).toBe(true);
	});

	it("reports an override equal to the default as an override", () => {
		const { effective } = new TransportSettings({ publish: { maxCount: 64 } });

		expect(effective.publish.maxCount).toEqual({
			value: 64,
			unit: "operations",
			source: "override",
		});
	});

	it("keeps the value it was given when the caller changes its options later", () => {
		const publish = { maxCount: 64 };
		const { effective } = new TransportSettings({ publish });

		publish.maxCount = 2;

		expect(effective.publish.maxCount.value).toBe(64);
	});

	it("inherits the default for a field given as undefined", () => {
		const { effective } = new TransportSettings({
			publish: { timeoutMs: undefined },
		});

		expect(effective.publish.timeoutMs.source).toBe("default");
	});

	it("leaves the settlement limits at their defaults when only publish is set", () => {
		const { effective } = new TransportSettings({ publish: { maxCount: 2 } });

		expect(effective.settlement).toEqual(
			new TransportSettings().effective.settlement,
		);
	});

	describe("in a standalone publish window", () => {
		it.each([
			["a byte budget below one frame", { maxBytes: 65535 }],
			["a timeout over the limit", { timeoutMs: 10001 }],
		])("refuses %s", (_, options) => {
			expect(() => new PublishWindow(new FakeClock(), options)).toThrow(
				InvalidFlumeConfigurationError,
			);
		});

		it("adopts the limits of transport settings", () => {
			const settings = new TransportSettings({
				publish: { maxCount: 128, maxBytes: 4194304, timeoutMs: 100 },
			});

			expect(new PublishWindow(new FakeClock(), settings).limits).toBe(
				settings.publish,
			);
		});
	});
});
