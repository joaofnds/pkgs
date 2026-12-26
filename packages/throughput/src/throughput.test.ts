import { beforeEach, describe, expect, it } from "bun:test";

import { FakeClock } from "./test-support/fake-clock";
import { hitTimes } from "./test-support/hit-times";
import { Throughput } from "./throughput";

describe(Throughput, () => {
	let clock: FakeClock;
	let throughput: Throughput;

	beforeEach(() => {
		clock = new FakeClock();
		throughput = new Throughput({ probeSize: 10, probeInterval: 100, clock });
	});

	it("starts at 0", () => {
		expect(throughput.perSecond()).toBe(0);
	});

	it("reports the hits of its window for each period", () => {
		hitTimes(throughput, 30);
		clock.advance(100);

		expect({
			probe: throughput.perProbe(),
			millisecond: throughput.perMillisecond(),
			second: throughput.perSecond(),
			minute: throughput.perMinute(),
			hour: throughput.perHour(),
		}).toEqual({
			probe: 3,
			millisecond: 0.03,
			second: 30,
			minute: 1800,
			hour: 108_000,
		});
	});

	it("leaves out the hits of a probe that still runs", () => {
		hitTimes(throughput, 2);
		clock.advance(1000);
		hitTimes(throughput, 5);
		clock.advance(99);

		expect(throughput.perSecond()).toBe(2);
	});

	it("adds up the probes of its window", () => {
		hitTimes(throughput, 2);
		clock.advance(100);
		hitTimes(throughput, 3);
		clock.advance(900);

		expect(throughput.perSecond()).toBe(5);
	});

	it("drops a probe once a whole window has passed since it ended", () => {
		hitTimes(throughput, 2);
		clock.advance(100);
		hitTimes(throughput, 3);
		clock.advance(1000);

		expect(throughput.perSecond()).toBe(3);
	});

	it("falls to 0 after a window without a hit", () => {
		hitTimes(throughput, 2);
		clock.advance(1100);

		expect(throughput.perSecond()).toBe(0);
	});

	it("starts over when a hit follows a window without one", () => {
		hitTimes(throughput, 2);
		clock.advance(1100);
		hitTimes(throughput, 1);
		clock.advance(100);

		expect(throughput.perSecond()).toBe(1);
	});

	it.each([
		{ probeSize: 0, probeInterval: 1000 },
		{ probeSize: 1.5, probeInterval: 1000 },
		{ probeSize: Number.NaN, probeInterval: 1000 },
		{ probeSize: 60, probeInterval: 0 },
		{ probeSize: 60, probeInterval: Number.NaN },
		{ probeSize: 60, probeInterval: Number.POSITIVE_INFINITY },
	])("refuses $probeSize probes of $probeInterval ms", (options) => {
		expect(() => new Throughput(options)).toThrow(RangeError);
	});
});
