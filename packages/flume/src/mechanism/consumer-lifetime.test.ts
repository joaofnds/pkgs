import { beforeEach, describe, expect, it } from "bun:test";
import { ConsumerLifetime } from "./consumer-lifetime";

describe(ConsumerLifetime, () => {
	const cause = new Error("delivery refused");
	const refused = { status: "terminal", reason: "refused", cause } as const;
	let lifetime: ConsumerLifetime;

	beforeEach(() => {
		lifetime = new ConsumerLifetime("starting");
	});

	it("runs once started", () => {
		lifetime.run();

		expect(lifetime.state).toEqual({ status: "running" });
	});

	it("resolves its terminal outcome once it fails", async () => {
		lifetime.fail("refused", cause);

		expect(await lifetime.terminal).toEqual(refused);
	});

	it("tells an observer that comes after the end how it ended", () => {
		const observed: unknown[] = [];
		lifetime.fail("refused", cause);

		lifetime.observeTerminal((outcome) => observed.push(outcome));

		expect(observed).toEqual([refused]);
	});

	describe("when it is stopping", () => {
		it("does not run any more", () => {
			lifetime.drain();

			lifetime.run();

			expect(lifetime.state).toEqual({ status: "stopping" });
		});
	});

	describe("when it has ended", () => {
		beforeEach(() => {
			lifetime.fail("refused", cause);
		});

		it.each([
			{ name: "run", change: () => lifetime.run() },
			{ name: "drain", change: () => lifetime.drain() },
			{ name: "stop", change: () => lifetime.stop() },
			{ name: "fail", change: () => lifetime.fail("lost") },
		])("keeps its outcome after $name", ({ change }) => {
			change();

			expect(lifetime.state).toEqual(refused);
		});
	});

	describe("when an observer throws", () => {
		it("still tells the others", () => {
			const observed: unknown[] = [];
			lifetime.observeTerminal(() => {
				throw new Error("observer failed");
			});
			lifetime.observeTerminal((outcome) => observed.push(outcome));

			lifetime.fail("refused", cause);

			expect(observed).toEqual([refused]);
		});
	});
});
