import { describe, expect, it } from "bun:test";

import {
	ParkingRejectedError,
	ParkingRejectedReason,
	TopologyTarget,
} from "../index";

const orders = { topic: "orders" };
const charge = { topic: "orders", subscription: "charge" };

const REJECTIONS: readonly [ParkingRejectedReason, TopologyTarget, string][] = [
	[
		"not-declared",
		charge,
		'parking rejected (not-declared): subscription "charge" on topic "orders" was never declared',
	],
	["retired", orders, 'parking rejected (retired): topic "orders" was retired'],
	[
		"broadcast",
		charge,
		'parking rejected (broadcast): subscription "charge" on topic "orders" is broadcast, which parks no events',
	],
	[
		"unsupported-record-version",
		orders,
		'parking rejected (unsupported-record-version): topic "orders" has a record entry that a newer version of flume wrote',
	],
	[
		"invalid-record",
		charge,
		'parking rejected (invalid-record): subscription "charge" on topic "orders" has a damaged record entry',
	],
];

describe(ParkingRejectedError, () => {
	it.each(REJECTIONS)(
		"tells why it is %s for %j",
		(reason, target, message) => {
			const error = new ParkingRejectedError(reason, target);

			expect(error.message).toBe(message);
		},
	);
});
