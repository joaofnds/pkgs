import { beforeEach, describe, expect, it } from "bun:test";

import { nextTurn, rejectionOf } from "@joaofnds/flume-test-support";
import {
	extensionIntervalMs,
	SettlementUnconfirmedError,
} from "@joaofnds/flume/adapter";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import {
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";

import { DeliveryLease } from "./delivery-lease";
import { FailingRequests } from "./test-support/failing-requests";
import { UnfencedLease } from "./unfenced-lease";

const unbounded = new AbortController().signal;
const LEASE_MS = 6_000;
const HELD_FOR_MS = LEASE_MS - extensionIntervalMs(LEASE_MS);
const RETRY_DELAY_MS = 375;

describe(DeliveryLease, () => {
	let clock: FakeClock;
	let connection: { reconnecting: boolean };
	let terms: { leaseMs: number };
	let lease: DeliveryLease;

	beforeEach(() => {
		clock = new FakeClock();
		connection = { reconnecting: false };
		terms = { leaseMs: LEASE_MS };
		lease = new DeliveryLease({
			pulledAtMs: clock.monotonicNow(),
			terms,
			clock,
			random: new FakeRandom(0.5),
			connection,
		});
	});

	it("is held until two thirds of the lease have passed since the pull, and fenced after", () => {
		clock.advance(HELD_FOR_MS);

		const at = lease.fenced();
		clock.advance(1);

		expect([at, lease.fenced()]).toEqual([false, true]);
	});

	it("is held for two thirds of a lease raised while it is held", () => {
		terms.leaseMs = 2 * LEASE_MS;

		clock.advance(2 * HELD_FOR_MS);

		expect(lease.fenced()).toBe(false);
	});

	it("sends an extension the server did not confirm again, and counts the lease from the one confirmed", async () => {
		const extensions = new FailingRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
			failures: 1,
		});
		clock.advance(1_000);

		const renewal = lease.renew(extensions.confirm);
		await nextTurn();
		clock.advance(RETRY_DELAY_MS);
		await renewal;
		clock.advance(HELD_FOR_MS);
		const at = lease.fenced();
		clock.advance(1);

		expect({
			sentAfterMs: extensions.sentAfterMs,
			fenced: [at, lease.fenced()],
		}).toEqual({
			sentAfterMs: [1_000, 1_000 + RETRY_DELAY_MS],
			fenced: [false, true],
		});
	});

	it("sends no extension while the connection is down, and one once it is back", async () => {
		const extensions = new FailingRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
			failures: 0,
		});
		connection.reconnecting = true;

		const renewal = lease.renew(extensions.confirm);
		await nextTurn();
		connection.reconnecting = false;
		clock.advance(RETRY_DELAY_MS);
		await renewal;

		expect(extensions.sentAfterMs).toEqual([RETRY_DELAY_MS]);
	});

	it("sends no extension again once the delivery is handed back, which would take it again", async () => {
		const extensions = new FailingRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
		});
		const renewal = lease.renew(extensions.confirm);
		await nextTurn();

		await lease.handBack(async () => {});
		clock.advance(RETRY_DELAY_MS);
		await renewal;

		expect(extensions.sentAfterMs).toEqual([0]);
	});

	it("sends a hand-back once though nobody confirmed it, since a repeat could take the delivery from its next holder", async () => {
		const handBacks = new FailingRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
		});

		const rejection = await rejectionOf(lease.handBack(handBacks.confirm));

		expect({ rejection, sentAfterMs: handBacks.sentAfterMs }).toEqual({
			rejection: expect.any(SettlementUnconfirmedError),
			sentAfterMs: [0],
		});
	});

	it("sends no hand-back while the connection is down, since one that lands later can take the delivery from another holder", async () => {
		const handBacks = new FailingRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
			failures: 0,
		});
		connection.reconnecting = true;

		const rejection = await rejectionOf(lease.handBack(handBacks.confirm));

		expect({ rejection, sentAfterMs: handBacks.sentAfterMs }).toEqual({
			rejection: expect.any(SettlementUnconfirmedError),
			sentAfterMs: [],
		});
	});

	it("sends an acknowledgement again until the server confirms it, though the lease is no longer counted on", async () => {
		const acknowledgements = new FailingRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
			failures: 1,
		});
		clock.advance(HELD_FOR_MS + 1);

		const acknowledged = lease.acknowledge(acknowledgements.confirm, unbounded);
		await nextTurn();
		clock.advance(RETRY_DELAY_MS);
		await acknowledged;

		expect(acknowledgements.sentAfterMs).toEqual([
			HELD_FOR_MS + 1,
			HELD_FOR_MS + 1 + RETRY_DELAY_MS,
		]);
	});

	it("waits a random share longer than the shortest delay before it sends one again", async () => {
		const acknowledgements = new FailingRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
			failures: 1,
		});
		const acknowledged = lease.acknowledge(acknowledgements.confirm, unbounded);
		await nextTurn();

		clock.advance(RETRY_DELAY_MS - 1);
		const waiting = clock.pendingTimers;
		clock.advance(1);
		await acknowledged;

		expect([waiting, acknowledgements.sentAfterMs.length]).toEqual([1, 2]);
	});

	describe("when the server never confirms an extension", () => {
		it("rejects it once the lease can no longer be counted on", async () => {
			const failure = new SettlementUnconfirmedError(new Error("no reply"));
			const extensions = new FailingRequests({ clock, failure });
			clock.advance(HELD_FOR_MS);

			const rejection = rejectionOf(lease.renew(extensions.confirm));
			await nextTurn();
			clock.advance(RETRY_DELAY_MS);

			expect({
				rejection: await rejection,
				sentAfterMs: extensions.sentAfterMs,
			}).toEqual({
				rejection: failure,
				sentAfterMs: [HELD_FOR_MS],
			});
		});
	});

	describe("when nobody confirms an acknowledgement for a lease", () => {
		it("rejects it", async () => {
			const failure = new SettlementUnconfirmedError(new Error("no reply"));
			const acknowledgements = new FailingRequests({ clock, failure });

			const rejection = rejectionOf(
				lease.acknowledge(acknowledgements.confirm, unbounded),
			);
			await nextTurn();
			clock.advance(HELD_FOR_MS);
			await nextTurn();
			clock.advance(LEASE_MS - HELD_FOR_MS);

			expect({
				rejection: await rejection,
				sentAfterMs: acknowledgements.sentAfterMs,
			}).toEqual({ rejection: failure, sentAfterMs: [0, HELD_FOR_MS] });
		});
	});

	describe("when the server denies a settlement", () => {
		it("rejects at once with the denial, which another send would meet again", async () => {
			const failure = new RequestError("denied", {
				cause: new PermissionViolationError("denied", "publish", "$JS.ACK.x"),
			});
			const extensions = new FailingRequests({ clock, failure });

			const rejection = await rejectionOf(lease.renew(extensions.confirm));

			expect({ rejection, sentAfterMs: extensions.sentAfterMs }).toEqual({
				rejection: failure,
				sentAfterMs: [0],
			});
		});
	});
});

describe(UnfencedLease, () => {
	it("is never fenced, and still sends an extension after its lease ended", async () => {
		const clock = new FakeClock();
		const extensions = new FailingRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
			failures: 0,
		});
		const lease = new UnfencedLease(
			new DeliveryLease({
				pulledAtMs: clock.monotonicNow(),
				terms: { leaseMs: LEASE_MS },
				clock,
				random: new FakeRandom(0.5),
				connection: { reconnecting: false },
			}),
		);
		clock.advance(LEASE_MS + 1);

		const fenced = lease.fenced();
		await lease.renew(extensions.confirm);

		expect({ fenced, sentAfterMs: extensions.sentAfterMs }).toEqual({
			fenced: false,
			sentAfterMs: [LEASE_MS + 1],
		});
	});
});
