import { beforeEach, describe, expect, it } from "bun:test";

import { TopologyDriftObservation } from "../ports/probe";
import { DriftRecord } from "./drift-record";

const ATTEMPTS_DRIFT: TopologyDriftObservation = {
	topic: "orders",
	namespace: "billing",
	subscription: "charge",
	field: "retry.maxAttempts",
	declared: 7,
	actual: 3,
};

describe(DriftRecord, () => {
	let reported: TopologyDriftObservation[];
	let record: DriftRecord;

	beforeEach(() => {
		reported = [];
		record = new DriftRecord((observation) => reported.push(observation));
	});

	it("reports a drift once while it lasts", () => {
		record.add([ATTEMPTS_DRIFT]);

		record.replace([{ ...ATTEMPTS_DRIFT }], []);

		expect({ reported, current: record.current() }).toEqual({
			reported: [ATTEMPTS_DRIFT],
			current: [ATTEMPTS_DRIFT],
		});
	});

	it.each<[string, Partial<TopologyDriftObservation>]>([
		["topic", { topic: "refunds" }],
		["namespace", { namespace: "shipping" }],
		["subscription", { subscription: "notify" }],
		["field", { field: "leaseMs" }],
		["declared value", { declared: 5 }],
		["recorded value", { actual: 4 }],
	])("reports a second drift that differs only in its %s", (_, difference) => {
		const second = { ...ATTEMPTS_DRIFT, ...difference };
		record.add([ATTEMPTS_DRIFT]);

		record.add([second]);

		expect(reported).toEqual([ATTEMPTS_DRIFT, second]);
	});

	it("reports a drift again once it went away", () => {
		record.add([ATTEMPTS_DRIFT]);
		record.replace([], []);

		record.replace([ATTEMPTS_DRIFT], []);

		expect(reported).toEqual([ATTEMPTS_DRIFT, ATTEMPTS_DRIFT]);
	});

	describe("when a re-read could not read an entry", () => {
		const { topic, namespace, subscription } = ATTEMPTS_DRIFT;

		it("keeps the drift it holds for that entry", () => {
			record.add([ATTEMPTS_DRIFT]);

			record.replace([], [{ topic, namespace, subscription }]);

			expect(record.current()).toEqual([ATTEMPTS_DRIFT]);
		});

		it.each([
			["topic", { topic: "refunds", namespace, subscription }],
			["namespace", { topic, namespace: "shipping", subscription }],
			["subscription", { topic, namespace, subscription: "notify" }],
		])(
			"drops the drift of an entry that differs only in its %s",
			(_, unread) => {
				record.add([ATTEMPTS_DRIFT]);

				record.replace([], [unread]);

				expect(record.current()).toEqual([]);
			},
		);
	});
});
