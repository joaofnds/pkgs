import { describe, expect, it } from "bun:test";
import { DeliveryGapDetector, OBSERVED_LIMIT } from "./delivery-gap-detector";

function detectorAt(lastDeliveredId: string, entriesRead: number | "unknown") {
	return new DeliveryGapDetector({ lastDeliveredId, entriesRead });
}

function observeAll(detector: DeliveryGapDetector, ids: readonly string[]) {
	for (const id of ids) detector.observe(id);
}

describe(DeliveryGapDetector, () => {
	it("settles a window whose read counter matches the observed entries", () => {
		const detector = detectorAt("1-0", 1);
		observeAll(detector, ["2-0", "3-0"]);

		const audit = detector.audit({ lastDeliveredId: "3-0", entriesRead: 3 });

		expect(audit).toEqual({ kind: "settled", gaps: [] });
	});

	it("asks for a pending check when the read counter outruns the observed entries", () => {
		const detector = detectorAt("4-0", 4);
		detector.observe("6-0");

		const audit = detector.audit({ lastDeliveredId: "6-0", entriesRead: 6 });

		expect(audit).toEqual({ kind: "check", after: "4-0", through: "6-0" });
	});

	it("reports the entries a read skipped when none of them is pending", () => {
		const detector = detectorAt("4-0", 4);
		detector.observe("6-0");
		detector.audit({ lastDeliveredId: "6-0", entriesRead: 6 });

		const gaps = detector.settle([]);

		expect(gaps).toEqual([{ after: "4-0", through: "6-0", missed: 1 }]);
	});

	it("counts the next window from the settled position", () => {
		const detector = detectorAt("4-0", 4);
		detector.observe("6-0");
		detector.audit({ lastDeliveredId: "6-0", entriesRead: 6 });
		detector.settle([]);
		detector.observe("7-0");

		const audit = detector.audit({ lastDeliveredId: "7-0", entriesRead: 7 });

		expect(audit).toEqual({ kind: "settled", gaps: [] });
	});

	it("ignores observed entries at or below the window start", () => {
		const detector = detectorAt("3-0", 3);
		observeAll(detector, ["2-0", "3-0", "4-0"]);

		const audit = detector.audit({ lastDeliveredId: "4-0", entriesRead: 4 });

		expect(audit).toEqual({ kind: "settled", gaps: [] });
	});

	describe("when it starts past the group's position", () => {
		it("reports nothing while the group has not read past its start", () => {
			const detector = detectorAt("100-3", 3);

			const audit = detector.audit({
				lastDeliveredId: "100-1",
				entriesRead: 1,
			});

			expect(audit).toEqual({ kind: "settled", gaps: [] });
		});

		it("counts from its start once the group reads past it", () => {
			const detector = detectorAt("100-3", 3);
			detector.audit({ lastDeliveredId: "100-1", entriesRead: 1 });
			detector.observe("100-4");

			const audit = detector.audit({
				lastDeliveredId: "100-4",
				entriesRead: 4,
			});

			expect(audit).toEqual({ kind: "settled", gaps: [] });
		});
	});

	describe("when a read's reply was lost", () => {
		it("reports nothing while the unobserved entries are pending", () => {
			const detector = detectorAt("1-0", 1);
			detector.audit({ lastDeliveredId: "4-0", entriesRead: 4 });

			const gaps = detector.settle(["2-0", "3-0", "4-0"]);

			expect(gaps).toEqual([]);
		});

		it("settles without a check once the entries were recovered", () => {
			const detector = detectorAt("1-0", 1);
			observeAll(detector, ["2-0", "3-0", "4-0"]);

			const audit = detector.audit({ lastDeliveredId: "4-0", entriesRead: 4 });

			expect(audit).toEqual({ kind: "settled", gaps: [] });
		});

		it("counts an entry observed between the audit and the settle", () => {
			const detector = detectorAt("1-0", 1);
			detector.audit({ lastDeliveredId: "4-0", entriesRead: 4 });
			observeAll(detector, ["2-0", "3-0", "4-0"]);

			const gaps = detector.settle([]);

			expect(gaps).toEqual([]);
		});

		it("does not count a pending entry it observed as lost", () => {
			const detector = detectorAt("1-0", 1);
			observeAll(detector, ["2-0", "4-0"]);
			detector.audit({ lastDeliveredId: "4-0", entriesRead: 4 });

			const gaps = detector.settle(["2-0", "4-0"]);

			expect(gaps).toEqual([{ after: "1-0", through: "4-0", missed: 1 }]);
		});

		it("reports only the trimmed entry beside a pending one", () => {
			const detector = detectorAt("1-0", 1);
			detector.observe("4-0");
			detector.audit({ lastDeliveredId: "4-0", entriesRead: 4 });

			const gaps = detector.settle(["2-0"]);

			expect(gaps).toEqual([{ after: "1-0", through: "4-0", missed: 1 }]);
		});
	});

	describe("when the counts cannot balance", () => {
		it("reports unknown for more observed entries than the counter read", () => {
			const detector = detectorAt("1-0", 1);
			observeAll(detector, ["2-0", "3-0"]);

			const audit = detector.audit({ lastDeliveredId: "3-0", entriesRead: 2 });

			expect(audit).toEqual({
				kind: "settled",
				gaps: [{ after: "1-0", through: "3-0", missed: "unknown" }],
			});
		});

		it("reports unknown for more pending entries than the counter read", () => {
			const detector = detectorAt("1-0", 1);
			detector.audit({ lastDeliveredId: "3-0", entriesRead: 2 });

			const gaps = detector.settle(["2-0", "3-0"]);

			expect(gaps).toEqual([
				{ after: "1-0", through: "3-0", missed: "unknown" },
			]);
		});
	});

	describe("when the read counter is unknown", () => {
		it("reports unknown for the window the group advanced through", () => {
			const detector = detectorAt("2-0", 2);
			detector.observe("3-0");

			const audit = detector.audit({
				lastDeliveredId: "5-0",
				entriesRead: "unknown",
			});

			expect(audit).toEqual({
				kind: "settled",
				gaps: [{ after: "2-0", through: "5-0", missed: "unknown" }],
			});
		});

		it("reports nothing for a group that did not advance", () => {
			const detector = detectorAt("2-0", "unknown");

			const audit = detector.audit({
				lastDeliveredId: "2-0",
				entriesRead: "unknown",
			});

			expect(audit).toEqual({ kind: "settled", gaps: [] });
		});

		it("reports unknown when an unknown start advanced to a known counter", () => {
			const detector = detectorAt("2-0", "unknown");

			const audit = detector.audit({ lastDeliveredId: "5-0", entriesRead: 5 });

			expect(audit).toEqual({
				kind: "settled",
				gaps: [{ after: "2-0", through: "5-0", missed: "unknown" }],
			});
		});

		it("counts exactly from the first audit with a known counter", () => {
			const detector = detectorAt("2-0", "unknown");
			detector.audit({ lastDeliveredId: "2-0", entriesRead: 2 });
			detector.observe("3-0");

			const audit = detector.audit({ lastDeliveredId: "3-0", entriesRead: 3 });

			expect(audit).toEqual({ kind: "settled", gaps: [] });
		});

		it("reports an unknown window once", () => {
			const detector = detectorAt("2-0", 2);
			detector.audit({ lastDeliveredId: "5-0", entriesRead: "unknown" });

			const audit = detector.audit({
				lastDeliveredId: "5-0",
				entriesRead: "unknown",
			});

			expect(audit).toEqual({ kind: "settled", gaps: [] });
		});
	});

	describe("when more entries are observed than it holds", () => {
		it("does not hold entries at or below the window start", () => {
			const start = OBSERVED_LIMIT * 2;
			const detector = detectorAt(`0-${start}`, start);
			observeAll(
				detector,
				Array.from(
					{ length: OBSERVED_LIMIT + 1 },
					(_, index) => `0-${index + 1}`,
				),
			);
			detector.observe(`0-${start + 1}`);

			const audit = detector.audit({
				lastDeliveredId: `0-${start + 1}`,
				entriesRead: start + 1,
			});

			expect(audit).toEqual({ kind: "settled", gaps: [] });
		});

		it("drops the entries a settled window counted", () => {
			const detector = detectorAt("0-0", 0);
			observeAll(
				detector,
				Array.from({ length: OBSERVED_LIMIT }, (_, index) => `0-${index + 1}`),
			);
			detector.audit({
				lastDeliveredId: `0-${OBSERVED_LIMIT}`,
				entriesRead: OBSERVED_LIMIT,
			});
			detector.observe(`0-${OBSERVED_LIMIT + 1}`);

			const audit = detector.audit({
				lastDeliveredId: `0-${OBSERVED_LIMIT + 1}`,
				entriesRead: OBSERVED_LIMIT + 1,
			});

			expect(audit).toEqual({ kind: "settled", gaps: [] });
		});

		it("reports a window unknown when it overflows during the pending check, and the window after it", () => {
			const detector = detectorAt("0-1", 1);
			detector.observe("0-2");
			detector.audit({ lastDeliveredId: "0-3", entriesRead: 3 });
			observeAll(
				detector,
				Array.from({ length: OBSERVED_LIMIT }, (_, index) => `0-${index + 4}`),
			);

			const gaps = detector.settle(["0-3"]);
			const next = detector.audit({
				lastDeliveredId: `0-${OBSERVED_LIMIT + 3}`,
				entriesRead: OBSERVED_LIMIT + 3,
			});

			expect(gaps).toEqual([
				{ after: "0-1", through: "0-3", missed: "unknown" },
			]);
			expect(next).toEqual({
				kind: "settled",
				gaps: [
					{
						after: "0-3",
						through: `0-${OBSERVED_LIMIT + 3}`,
						missed: "unknown",
					},
				],
			});
		});

		it("reports the window unknown", () => {
			const detector = detectorAt("0-1", 0);
			observeAll(
				detector,
				Array.from(
					{ length: OBSERVED_LIMIT + 1 },
					(_, index) => `0-${index + 2}`,
				),
			);

			const audit = detector.audit({
				lastDeliveredId: `0-${OBSERVED_LIMIT + 2}`,
				entriesRead: OBSERVED_LIMIT + 1,
			});

			expect(audit).toEqual({
				kind: "settled",
				gaps: [
					{
						after: "0-1",
						through: `0-${OBSERVED_LIMIT + 2}`,
						missed: "unknown",
					},
				],
			});
		});
	});
});
