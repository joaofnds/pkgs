import { describe, expect, it } from "bun:test";
import { coreSources } from "./test-support/core-sources";
import { importsOutside } from "./test-support/imports-outside";

const ASYNC_ROUTINE = /\basync\s+(?:function\b|\(|\w+\s*[(<])/;
const MUTABLE_STATE = [
	/^(?:export )?(?:let|var) /m,
	/^(?:export )?const \w+\s*(?::[^=]+)?=\s*new (?:Map|Set|WeakMap|WeakSet)\b/m,
	/^\s+(?:(?:private|protected|public) )?static (?!readonly\b|async\b|get\b|set\b)\w+\s*[?!]?\s*[:=;]/m,
	/^\s+(?:(?:private|protected|public) )?static readonly \w+\s*(?::[^=]+)?=\s*new (?:Map|Set|WeakMap|WeakSet)\b/m,
];
const CLASS = /^(?:export )?(?:abstract )?class \w+(?: extends (\w+))?/gm;

describe("core layering", () => {
	it("keeps the domain free of every other layer", () => {
		expect(importsOutside("domain", ["domain"])).toEqual([]);
	});

	it("lets ports depend on the domain alone", () => {
		expect(importsOutside("ports", ["ports", "domain"])).toEqual([]);
	});

	it("lets the mechanism adapters share depend on ports and the domain alone", () => {
		expect(
			importsOutside("mechanism", ["mechanism", "ports", "domain"]),
		).toEqual([]);
	});

	it("keeps every class in ports an error the ports name", () => {
		const classes = coreSources()
			.filter((file) => file.layer === "ports")
			.flatMap((file) =>
				[...file.text.matchAll(CLASS)].map(([declaration]) => declaration),
			);

		expect(
			classes.filter((declaration) => !/ extends \w*Error$/.test(declaration)),
		).toEqual([]);
	});

	it("keeps every routine that drives a port out of ports", () => {
		expect(
			coreSources()
				.filter(
					(file) => file.layer === "ports" && ASYNC_ROUTINE.test(file.text),
				)
				.map((file) => file.path),
		).toEqual([]);
	});

	it("keeps no state shared across instances, at module level or in a static field", () => {
		expect(
			coreSources()
				.filter((file) => MUTABLE_STATE.some((form) => form.test(file.text)))
				.map((file) => file.path),
		).toEqual([]);
	});
});
