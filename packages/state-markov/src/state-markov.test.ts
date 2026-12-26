import { describe, expect, it } from "bun:test";

import { InvalidWeightError } from "./invalid-weight-error";
import { NoStatesError } from "./no-states-error";
import { StateMarkov } from "./state-markov";
import { FixedRandom } from "./test-support/fixed-random";
import { namesVisited } from "./test-support/names-visited";
import { UndefinedStateError } from "./undefined-state-error";

describe(StateMarkov, () => {
	it.each([
		["a", { a: { b: 1 }, b: { a: 1 } }],
		["b", { b: { a: 1 }, a: { b: 1 } }],
	])("starts at %s, the first state of its spec", (first, spec) => {
		expect(new StateMarkov(spec).currentState.name).toBe(first);
	});

	it("follows the only neighbor of each state", () => {
		const chain = new StateMarkov({ a: { b: 1 }, b: { c: 1 }, c: { a: 1 } });

		expect(namesVisited(chain, 4)).toEqual(["b", "c", "a", "b"]);
	});

	it("moves on its own source of randomness when it is given none", () => {
		const chain = new StateMarkov({
			a: { a: 1, b: 1 },
			b: { a: 1, b: 1 },
		});

		expect(new Set(namesVisited(chain, 200))).toEqual(new Set(["a", "b"]));
	});

	it.each([
		{ fraction: 0, next: "a" },
		{ fraction: 0.24, next: "a" },
		{ fraction: 0.25, next: "b" },
		{ fraction: 0.99, next: "b" },
	])(
		"moves to $next when it draws $fraction of weights 1 and 3",
		({ fraction, next }) => {
			const chain = new StateMarkov(
				{ a: { a: 1, b: 3 }, b: {} },
				{ random: new FixedRandom([fraction]) },
			);

			expect(namesVisited(chain, 1)).toEqual([next]);
		},
	);

	it.each([
		{ sum: "less than 1", weights: { a: 0.1, b: 0.1 } },
		{ sum: "more than 1", weights: { a: 40, b: 40 } },
	])("splits equal weights evenly when they add up to $sum", ({ weights }) => {
		const spec = { a: weights, b: weights };
		const random = new FixedRandom([0.49, 0.5]);

		const chain = new StateMarkov(spec, { random });

		expect(namesVisited(chain, 2)).toEqual(["a", "b"]);
	});

	it("takes weights whose sum rounds to just over 1", () => {
		const even = { a: 0.2, b: 0.4, c: 0.3, d: 0.1 };

		const chain = new StateMarkov(
			{ a: even, b: even, c: even, d: even },
			{ random: new FixedRandom([0.19, 0.59, 0.89, 0.91]) },
		);

		expect(namesVisited(chain, 4)).toEqual(["a", "b", "c", "d"]);
	});

	it("never moves to a neighbor of weight 0", () => {
		const chain = new StateMarkov(
			{ a: { b: 0, a: 1, c: 0 }, b: {}, c: {} },
			{ random: new FixedRandom([0, 1 - Number.EPSILON / 2]) },
		);

		expect(namesVisited(chain, 2)).toEqual(["a", "a"]);
	});

	it.each<{ neighbors: string; end: Record<string, number> }>([
		{ neighbors: "no neighbors", end: {} },
		{ neighbors: "only neighbors of weight 0", end: { start: 0 } },
	])("stays at a state with $neighbors", ({ end }) => {
		const chain = new StateMarkov({ start: { end: 1 }, end });

		expect(namesVisited(chain, 3)).toEqual(["end", "end", "end"]);
	});

	describe("when the spec names a neighbor that is no state", () => {
		it("throws the neighbor's name", () => {
			expect(() => new StateMarkov({ a: { b: 1 } })).toThrow(
				new UndefinedStateError("b"),
			);
		});
	});

	describe("when the spec has no states", () => {
		it("throws", () => {
			expect(() => new StateMarkov({})).toThrow(NoStatesError);
		});
	});

	describe("when a weight is no share of anything", () => {
		it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
			"throws for %p",
			(weight) => {
				expect(
					() => new StateMarkov({ a: { b: 1 }, b: { a: weight } }),
				).toThrow(
					new InvalidWeightError({ state: "b", neighbor: "a", weight }),
				);
			},
		);
	});
});
