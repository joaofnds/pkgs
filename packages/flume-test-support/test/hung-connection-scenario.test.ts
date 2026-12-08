import { describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import { EffectJournal } from "../src/effect-journal";
import {
	HungConnectionControls,
	hungConnectionScenario,
} from "../src/hung-connection-scenario";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";

const LEASE_MS = 5_000;

function controlsOn(
	server: FakeServer,
	hang: () => Promise<void>,
): HungConnectionControls {
	return {
		topic: "orders",
		leaseMs: LEASE_MS,
		deliverWithinMs: LEASE_MS + 1_000,
		confirmAgainWithinMs: 1_000,
		broker: (instance) => server.connect(instance),
		storedEvents: { has: async () => false },
		hang,
	};
}

/** Connects to `server`, and resolves `refused` once the broker refuses a publish. */
function refusalsObserved(
	server: FakeServer,
	refused: PromiseWithResolvers<void>,
	connected: FakeBroker[],
): HungConnectionControls["broker"] {
	return (instance) => {
		const broker = server.connect(instance);
		const publish = broker.publish.bind(broker);
		broker.publish = (...args) =>
			publish(...args).catch((error: unknown) => {
				refused.resolve();
				throw error;
			});
		connected.push(broker);
		return broker;
	};
}

/** Writes two records for every commit, as a handler whose effect is not idempotent would. */
class DoublingJournal implements EffectJournal {
	private readonly written = new Map<string, string[]>();

	commit(key: string): void {
		this.written.set(key, [`${key}-first`, `${key}-second`]);
	}

	records(key: string): readonly string[] {
		return this.written.get(key) ?? [];
	}
}

describe(hungConnectionScenario, () => {
	describe("when its delivery bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			let hangs = 0;

			const refusal = await rejectionOf(
				hungConnectionScenario({
					...controlsOn(new FakeServer(), async () => {
						hangs += 1;
					}),
					deliverWithinMs: LEASE_MS,
				}),
			);

			expect([refusal, hangs]).toEqual([expect.any(RangeError), 0]);
		});
	});

	describe("when the broker confirms emits on both sides of the hang", () => {
		it("reports each confirmed emit taking effect once", async () => {
			let hangs = 0;

			const { confirmedBeforeHang, confirmedAfterHang, effects } =
				await hungConnectionScenario(
					controlsOn(new FakeServer({ clock: new SystemClock() }), async () => {
						hangs += 1;
					}),
				);

			expect([
				hangs,
				confirmedBeforeHang > 0,
				confirmedAfterHang > 0,
				effects,
			]).toEqual([1, true, true, confirmedBeforeHang + confirmedAfterHang]);
		});
	});

	describe("when an emit takes effect twice", () => {
		it("fails the run with that duplicate", async () => {
			const failure = await rejectionOf(
				hungConnectionScenario({
					...controlsOn(
						new FakeServer({ clock: new SystemClock() }),
						async () => {},
					),
					journal: new DoublingJournal(),
				}),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "multiple-effects" }),
			);
		});
	});

	describe("when a failing run's stop also fails", () => {
		it("reports both failures", async () => {
			const server = new FakeServer({ clock: new SystemClock() });
			const refusal = new Error("the connection refuses to close");

			const failure = await rejectionOf(
				hungConnectionScenario({
					...controlsOn(server, async () => {}),
					broker: (instance) => {
						const broker = server.connect(instance);
						broker.failClosesWith(refusal);
						return broker;
					},
					journal: new DoublingJournal(),
				}),
			);

			expect(failure).toEqual(
				anError(AggregateError, {
					errors: [
						anError(LedgerEvidenceError, { problem: "multiple-effects" }),
						expect.anything(),
					],
				}),
			);
		});
	});

	describe("when the broker refuses emits during the hang", () => {
		it("reports each confirmed emit taking effect once", async () => {
			const server = new FakeServer({ clock: new SystemClock() });
			const refused = Promise.withResolvers<void>();
			const connected: FakeBroker[] = [];

			const { confirmedBeforeHang, confirmedAfterHang, effects } =
				await hungConnectionScenario({
					...controlsOn(server, async () => {
						for (const broker of connected) broker.dropConnection();
						await refused.promise;
						for (const broker of connected) broker.restoreConnection();
					}),
					broker: refusalsObserved(server, refused, connected),
				});

			expect(effects).toBe(confirmedBeforeHang + confirmedAfterHang);
		});
	});
});
