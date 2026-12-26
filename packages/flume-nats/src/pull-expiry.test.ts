import { describe, expect, it } from "bun:test";

import { extensionIntervalMs, MAX_LEASE_MS } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import {
	MAX_PULL_EXPIRY_MS,
	MIN_PULL_EXPIRY_MS,
	pullExpiryMs,
} from "./pull-expiry";

describe(pullExpiryMs, () => {
	it.each([
		{ leaseMs: MIN_LEASE_MS, expiryMs: MIN_PULL_EXPIRY_MS },
		{ leaseMs: 12_000, expiryMs: 2_000 },
		{ leaseMs: MAX_LEASE_MS, expiryMs: MAX_PULL_EXPIRY_MS },
	])(
		"pulls for $expiryMs ms under a $leaseMs ms lease",
		({ leaseMs, expiryMs }) => {
			expect(pullExpiryMs(leaseMs)).toBe(expiryMs);
		},
	);

	it.each([MIN_LEASE_MS, 5_999, 6_000, MAX_LEASE_MS])(
		"ends a pull before the first extension of a %i ms lease",
		(leaseMs) => {
			expect(pullExpiryMs(leaseMs)).toBeLessThan(extensionIntervalMs(leaseMs));
		},
	);
});
