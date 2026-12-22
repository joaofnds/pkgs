import { beforeEach, describe, expect, it } from "bun:test";
import {
	extensionIntervalMs,
	SettlementUnconfirmedError,
	SystemClock,
} from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import {
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";
import { rejectionOf } from "../test/rejection-of";
import { DeliveryLease, EXTENSION_RETRY_DELAY_MS } from "./delivery-lease";
import { UnansweredRequests } from "./test-support/unanswered-requests";
import { UnfencedLease } from "./unfenced-lease";

const LEASE_MS = 6_000;
const HELD_FOR_MS = LEASE_MS - extensionIntervalMs(LEASE_MS);

/** Resolves once a request waits on the clock to be sent again. */
function sendingAgainOn(clock: FakeClock): Promise<void> {
	return pollUntil(
		"the request waits to be sent again",
		() => clock.pendingTimers === 1,
		1_000,
		new SystemClock(),
	);
}

describe(DeliveryLease, () => {
	let clock: FakeClock;
	let connection: { reconnecting: boolean };
	let lease: DeliveryLease;

	beforeEach(() => {
		clock = new FakeClock();
		connection = { reconnecting: false };
		lease = new DeliveryLease({
			pulledAtMs: 0,
			leaseMs: LEASE_MS,
			clock,
			connection,
		});
	});

	it("is held until two thirds of the lease have passed since the pull, and fenced after", () => {
		clock.advance(HELD_FOR_MS);
		const at = lease.fenced();
		clock.advance(1);

		expect([at, lease.fenced()]).toEqual([false, true]);
	});

	it("sends an extension the server did not confirm again, and counts the lease from the one confirmed", async () => {
		const extensions = new UnansweredRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
			failures: 1,
		});
		clock.advance(1_000);

		const renewal = lease.renew(extensions.confirm);
		await sendingAgainOn(clock);
		clock.advance(EXTENSION_RETRY_DELAY_MS);
		await renewal;
		clock.advance(HELD_FOR_MS);
		const at = lease.fenced();
		clock.advance(1);

		expect({
			sentAt: extensions.sentAt,
			fenced: [at, lease.fenced()],
		}).toEqual({
			sentAt: [1_000, 1_000 + EXTENSION_RETRY_DELAY_MS],
			fenced: [false, true],
		});
	});

	it("sends no extension while the connection is down, and one once it is back", async () => {
		const extensions = new UnansweredRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
			failures: 0,
		});
		connection.reconnecting = true;

		const renewal = lease.renew(extensions.confirm);
		await sendingAgainOn(clock);
		connection.reconnecting = false;
		clock.advance(EXTENSION_RETRY_DELAY_MS);
		await renewal;

		expect(extensions.sentAt).toEqual([EXTENSION_RETRY_DELAY_MS]);
	});

	it("rejects an extension the server never confirmed once the lease can no longer be counted on", async () => {
		const failure = new SettlementUnconfirmedError();
		const extensions = new UnansweredRequests({ clock, failure });
		clock.advance(HELD_FOR_MS);

		const rejection = rejectionOf(lease.renew(extensions.confirm));
		await sendingAgainOn(clock);
		clock.advance(EXTENSION_RETRY_DELAY_MS);

		expect({ rejection: await rejection, sentAt: extensions.sentAt }).toEqual({
			rejection: failure,
			sentAt: [HELD_FOR_MS],
		});
	});

	it("rejects at once with a denial, which another send would meet again", async () => {
		const failure = new RequestError("denied", {
			cause: new PermissionViolationError("denied", "publish", "$JS.ACK.x"),
		});
		const extensions = new UnansweredRequests({ clock, failure });

		const rejection = await rejectionOf(lease.renew(extensions.confirm));

		expect({ rejection, sentAt: extensions.sentAt }).toEqual({
			rejection: failure,
			sentAt: [0],
		});
	});
});

describe(UnfencedLease, () => {
	it("is never fenced, and still sends an extension after its lease ended", async () => {
		const clock = new FakeClock();
		const extensions = new UnansweredRequests({
			clock,
			failure: new SettlementUnconfirmedError(),
			failures: 0,
		});
		const lease = new UnfencedLease(
			new DeliveryLease({
				pulledAtMs: 0,
				leaseMs: LEASE_MS,
				clock,
				connection: { reconnecting: false },
			}),
		);
		clock.advance(LEASE_MS + 1);

		const fenced = lease.fenced();
		await lease.renew(extensions.confirm);

		expect({ fenced, sentAt: extensions.sentAt }).toEqual({
			fenced: false,
			sentAt: [LEASE_MS + 1],
		});
	});
});
