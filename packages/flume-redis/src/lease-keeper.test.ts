import { describe, expect, it } from "bun:test";
import { Hold } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { LeaseKeeper } from "./lease-keeper";

const INTERVAL_MS = 10_000;

class ScriptedHolder {
	extensions = 0;
	private readonly replies: PromiseWithResolvers<Hold>[] = [];

	readonly extend = (): Promise<Hold> => {
		this.extensions++;
		const reply = Promise.withResolvers<Hold>();
		this.replies.push(reply);
		return reply.promise;
	};

	async answer(hold: Hold): Promise<void> {
		this.replies.shift()?.resolve(hold);
		await Promise.resolve();
	}

	async refuse(): Promise<void> {
		this.replies.shift()?.reject(new Error("connection lost"));
		await Promise.resolve();
	}
}

function kept() {
	const clock = new FakeClock();
	const holder = new ScriptedHolder();
	const keeper = new LeaseKeeper(clock, INTERVAL_MS, holder.extend);
	return { clock, holder, keeper };
}

describe(LeaseKeeper.name, () => {
	it("extends once each interval", async () => {
		const { clock, holder } = kept();

		clock.advance(INTERVAL_MS);
		await holder.answer("held");
		clock.advance(INTERVAL_MS);

		expect(holder.extensions).toBe(2);
	});

	it("skips an interval while its previous extension is unanswered", () => {
		const { clock, holder } = kept();

		clock.advance(INTERVAL_MS * 3);

		expect(holder.extensions).toBe(1);
	});

	it("extends again after an extension fails", async () => {
		const { clock, holder } = kept();
		clock.advance(INTERVAL_MS);

		await holder.refuse();
		clock.advance(INTERVAL_MS);

		expect(holder.extensions).toBe(2);
	});

	describe("when an extension finds the delivery fenced", () => {
		it("extends no more", async () => {
			const { clock, holder } = kept();
			clock.advance(INTERVAL_MS);

			await holder.answer("fenced");
			clock.advance(INTERVAL_MS * 3);

			expect(holder.extensions).toBe(1);
		});
	});

	describe("when stopped", () => {
		it("extends no more", () => {
			const { clock, holder, keeper } = kept();

			keeper.stop();
			clock.advance(INTERVAL_MS * 3);

			expect(holder.extensions).toBe(0);
		});
	});
});
