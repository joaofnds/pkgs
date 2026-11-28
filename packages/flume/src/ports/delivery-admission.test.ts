import { describe, expect, it } from "bun:test";
import { FakeRecoveryTime } from "../test-support/fake-recovery-time";
import { DeliveryAdmission } from "./delivery-admission";
import { DeliveryAdmissionError } from "./delivery-admission-error";
import {
	type DeliveryExecution,
	finishHandler,
	guardDeliveryExecution,
} from "./delivery-execution";

const limits = {
	slots: 1,
	leaseMs: 30_000,
	handlerTimeoutMs: 10_000,
	settlementTimeoutMs: 5_000,
	frameBytes: 65_536,
};

function admissionError(reason: DeliveryAdmissionError["reason"]) {
	return expect.objectContaining({
		constructor: DeliveryAdmissionError,
		reason,
	});
}

describe("delivery admission", () => {
	it("keeps a stopped worker's running handler charged through replacement and admits an independent sibling", async () => {
		const time = new FakeRecoveryTime();
		const owner = new DeliveryAdmission(time);
		const predecessor = owner.bind("jobs", limits);
		const hold = Promise.withResolvers<void>();
		const first = await predecessor.reserve(1);
		let active!: DeliveryExecution;
		const running = first.run(async (execution) => {
			active = execution;
			await hold.promise;
		});
		predecessor.close();
		expect(active.signal.aborted).toBe(true);
		expect(() => active.assertCanSettle()).toThrow();

		const replacement = owner.bind("jobs", limits);
		const next = replacement.reserve(1);
		const sibling = owner.bind("events", limits);
		const separate = await sibling.reserve(1);
		expect(await separate.run(async () => "handled")).toBe("handled");
		sibling.close();
		expect(owner.snapshot()).toEqual({
			members: 1,
			bindings: 1,
			slots: 1,
			bytes: 65_536,
			waiters: 1,
		});
		hold.resolve();
		await running;
		const resumed = await next;
		expect(await resumed.run(async () => "replacement handled")).toBe(
			"replacement handled",
		);
		replacement.close();
		expect(owner.snapshot()).toEqual({
			members: 0,
			bindings: 0,
			slots: 0,
			bytes: 0,
			waiters: 0,
		});
		expect(time.pendingTimers).toBe(0);
	});

	it("keeps unreturned positions reserved after close until the physical pull retires", async () => {
		const owner = new DeliveryAdmission(new FakeRecoveryTime());
		const member = owner.bind("events", { ...limits, slots: 2 });
		const pull = await member.reserve(12);
		expect(pull.count).toBe(2);
		member.close();
		expect(owner.snapshot().bytes).toBe(2 * limits.frameBytes);
		expect(() => owner.bind("events", { ...limits, slots: 4 })).toThrow(
			admissionError("policy"),
		);
		const later = owner.bind("events", { ...limits, slots: 2 });
		const pending = later.reserve(1);
		let invoked = false;
		await expect(
			pull.run(async () => {
				invoked = true;
			}),
		).rejects.toThrow();
		expect(invoked).toBe(false);
		const admitted = await pending;
		expect(admitted.count).toBe(1);
		pull.release();
		pull.release();
		expect(owner.snapshot().slots).toBe(1);
		later.close();
		admitted.release();
		expect(owner.snapshot().members).toBe(0);
	});

	it("checks the request's age before host entry and at a deferred acknowledgement", async () => {
		const time = new FakeRecoveryTime();
		const owner = new DeliveryAdmission(time);
		const member = owner.bind("jobs", limits);
		expect(member.maxPullWaitMs).toBe(5000);
		const poll = await member.reserve(1);
		await time.advance(4999);
		let delivered!: DeliveryExecution;
		await poll.run(async (execution) => {
			delivered = execution;
		});
		delivered.assertCanSettle();
		await time.advance(15_001);
		expect(() => delivered.assertCanSettle()).toThrow(admissionError("lease"));
		const late = await member.reserve(1);
		await time.advance(10_000);
		let calls = 0;
		await expect(late.run(async () => ++calls)).rejects.toThrow(
			admissionError("lease"),
		);
		expect(calls).toBe(0);
		expect(owner.snapshot().slots).toBe(0);
		member.close();
	});

	it("signals the cooperative deadline and keeps a cancellation-ignoring callback charged until it returns", async () => {
		const time = new FakeRecoveryTime();
		const owner = new DeliveryAdmission(time);
		const member = owner.bind("events", limits);
		const batch = await member.reserve(1);
		const stop = Promise.withResolvers<void>();
		let handler!: DeliveryExecution;
		const work = batch.run(async (execution) => {
			handler = execution;
			await stop.promise;
		});
		await time.advance(limits.handlerTimeoutMs);
		expect(handler.signal.aborted).toBe(true);
		expect(member.stalled).toBe(true);
		expect(() => handler.assertCanSettle()).toThrow(admissionError("deadline"));
		expect(owner.snapshot().slots).toBe(1);
		stop.resolve();
		await work;
		expect(member.stalled).toBe(false);
		member.close();
		expect(owner.snapshot().members).toBe(0);
	});

	it("checks the handler deadline after a blocked event loop before the lease margin is spent", async () => {
		const timers = new FakeRecoveryTime();
		let now = 0;
		const owner = new DeliveryAdmission({
			now: () => now,
			after: timers.after.bind(timers),
			random: timers.random,
		});
		const member = owner.bind("jobs", limits);
		const batch = await member.reserve(1);
		await batch.run(async (execution) => {
			now = 10001;
			expect(timers.pendingTimers).toBe(1);
			expect(() => execution.assertCanInvoke()).toThrow(
				admissionError("deadline"),
			);
			expect(execution.signal.aborted).toBe(true);
		});
		member.close();
	});

	it.each([1, 2, 3])(
		"returns capacity after monotonic read %i fails",
		async (faultAt) => {
			const time = new FakeRecoveryTime();
			let reads = 0;
			const owner = new DeliveryAdmission({
				...time,
				after: time.after.bind(time),
				now() {
					if (++reads === faultAt) throw new Error("clock unavailable");
					return 0;
				},
			});
			const member = owner.bind("jobs", limits);
			await expect(
				member.reserve(1).then((batch) => batch.run(async () => {})),
			).rejects.toThrow("clock unavailable");
			member.close();
			expect(owner.snapshot()).toEqual({
				members: 0,
				bindings: 0,
				slots: 0,
				bytes: 0,
				waiters: 0,
			});
		},
	);

	it("returns the slot when a host timer cannot be cancelled", async () => {
		const owner = new DeliveryAdmission({
			now: () => 0,
			random: () => 0,
			after: () => () => {
				throw new Error("timer cancellation failed");
			},
		});
		const member = owner.bind("jobs", limits);
		const grant = await member.reserve(1);
		await expect(grant.run(async () => {})).rejects.toThrow(
			"timer cancellation failed",
		);
		member.close();
		expect(owner.snapshot()).toEqual({
			members: 0,
			bindings: 0,
			slots: 0,
			bytes: 0,
			waiters: 0,
		});
	});

	it("charges registration wait against the native pull timeout before submission", async () => {
		const time = new FakeRecoveryTime();
		const member = new DeliveryAdmission(time).bind("jobs", limits);
		const batch = await member.reserve(1);
		expect(batch.remainingPullWaitMs()).toBe(5000);
		await time.advance(4999);
		expect(batch.remainingPullWaitMs()).toBe(1);
		await time.advance(2);
		expect(batch.remainingPullWaitMs()).toBe(0);
		batch.release();
		member.close();
	});

	it("lets a timely handler finish parking and acknowledge within its remaining lease", async () => {
		const time = new FakeRecoveryTime();
		const owner = new DeliveryAdmission(time);
		const member = owner.bind("jobs", limits);
		const batch = await member.reserve(1);
		await batch.run(async (execution) => {
			await time.advance(9900);
			const guarded = guardDeliveryExecution(execution, () => {});
			finishHandler({ ...guarded });
			guarded.assertCanInvoke();
			finishHandler(guarded);
			execution.assertCanSettle();
			await time.advance(200);
			execution.assertCanSettle();
			expect(execution.signal.aborted).toBe(false);
			expect(owner.snapshot().slots).toBe(1);
			expect(() => execution.assertCanInvoke()).toThrow(
				admissionError("closed"),
			);
		});
		member.close();
	});

	it("reports a stalled logical member when the physical session revokes the only running host", async () => {
		const member = new DeliveryAdmission(new FakeRecoveryTime()).bind(
			"jobs",
			limits,
		);
		const batch = await member.reserve(1);
		const release = Promise.withResolvers<void>();
		const session = new AbortController();
		const work = batch.run(async (execution) => {
			await release.promise;
			expect(execution.signal.aborted).toBe(true);
		}, session.signal);
		session.abort();
		expect(member.stalled).toBe(true);
		release.resolve();
		await work;
		expect(member.stalled).toBe(false);
		member.close();
	});

	it("reports a predecessor's ignored cancellation to the replacement until host completion", async () => {
		const owner = new DeliveryAdmission(new FakeRecoveryTime());
		const old = owner.bind("jobs", limits);
		const batch = await old.reserve(1);
		const release = Promise.withResolvers<void>();
		const work = batch.run(async (execution) => {
			expect("handlerFinished" in execution).toBe(false);
			await release.promise;
		});
		old.close();
		const next = owner.bind("jobs", limits);
		const observations: boolean[] = [];
		const detach = next.observeStall((stalled) => {
			observations.push(stalled);
		});
		expect(observations).toEqual([true]);
		release.resolve();
		await work;
		expect(observations).toEqual([true, false]);
		detach();
		next.close();
	});

	it("rejects queued pulls before a synchronous abort listener releases a slot", async () => {
		const owner = new DeliveryAdmission(new FakeRecoveryTime());
		const member = owner.bind("jobs", { ...limits, slots: 2 });
		const batch = await member.reserve(2);
		const hold = Promise.withResolvers<void>();
		const running = batch.run(async (execution) => {
			execution.signal.addEventListener("abort", () => batch.release(), {
				once: true,
			});
			await hold.promise;
		});
		const queued = member.reserve(1);
		member.close();
		await expect(queued).rejects.toThrow(admissionError("closed"));
		expect(owner.snapshot().slots).toBe(1);
		hold.resolve();
		await running;
		expect(owner.snapshot().members).toBe(0);
	});

	it("bounds pending binds and permits a held member to resume at the occupied-key limit", async () => {
		const owner = new DeliveryAdmission(new FakeRecoveryTime());
		const held = [];
		for (let i = 0; i < 256; i++) {
			const binding = owner.bind(String(i), limits);
			held.push(await binding.reserve(1));
			binding.close();
		}
		expect(() => owner.bind("overflow", limits)).toThrow(
			admissionError("capacity"),
		);
		const same = owner.bind("0", limits);
		const waiting = same.reserve(1);
		await expect(same.reserve(1)).rejects.toThrow(admissionError("pending"));
		same.close();
		await expect(waiting).rejects.toThrow(admissionError("closed"));
		for (const batch of held) batch.release();
		expect(owner.snapshot()).toEqual({
			members: 0,
			bindings: 0,
			slots: 0,
			bytes: 0,
			waiters: 0,
		});
		const rebound = owner.bind("overflow", limits);
		rebound.close();
	});
	it("serves queued bindings sharing one member in order as native positions retire", async () => {
		const owner = new DeliveryAdmission(new FakeRecoveryTime());
		const first = owner.bind("jobs", limits);
		const second = owner.bind("jobs", limits);
		const third = owner.bind("jobs", limits);
		const occupied = await first.reserve(1);
		const next = second.reserve(1),
			last = third.reserve(1);
		expect(owner.snapshot().waiters).toBe(2);
		occupied.release();
		const secondPull = await next;
		expect(owner.snapshot().waiters).toBe(1);
		secondPull.release();
		(await last).release();
		for (const binding of [first, second, third]) binding.close();
		expect(owner.snapshot().members).toBe(0);
	});

	it("bounds duplicate member bindings before allocating another pull waiter", () => {
		const owner = new DeliveryAdmission(new FakeRecoveryTime());
		const bindings = Array.from({ length: 256 }, () =>
			owner.bind("one member", limits),
		);
		expect(() => owner.bind("one member", limits)).toThrow(
			admissionError("capacity"),
		);
		expect(owner.snapshot()).toEqual({
			members: 1,
			bindings: 256,
			slots: 0,
			bytes: 0,
			waiters: 0,
		});
		for (const binding of bindings) binding.close();
		expect(owner.snapshot().members).toBe(0);
	});
	it("shares the same slots when a replacement stream has a different native frame ceiling", async () => {
		const owner = new DeliveryAdmission(new FakeRecoveryTime());
		const old = owner.bind("events", { ...limits, slots: 2 });
		const oldPull = await old.reserve(1);
		old.close();
		const next = owner.bind("events", {
			...limits,
			slots: 2,
			frameBytes: limits.frameBytes + 128,
		});
		const newPull = await next.reserve(2);
		expect(newPull.count).toBe(1);
		expect(owner.snapshot().bytes).toBe(2 * limits.frameBytes + 128);
		oldPull.release();
		expect(owner.snapshot().bytes).toBe(limits.frameBytes + 128);
		newPull.release();
		next.close();
		expect(owner.snapshot().bytes).toBe(0);
	});
});
