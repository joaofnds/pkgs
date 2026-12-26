import { describe, expect, it } from "bun:test";

import { coreSources } from "./test-support/core-sources";
import { importsOutside } from "./test-support/imports-outside";

const IMPORTS_BY_LAYER = [
	{ layer: "domain", imports: [] },
	{ layer: "ports", imports: ["domain"] },
	{ layer: "mechanism", imports: ["ports", "domain"] },
	{ layer: "clock", imports: ["ports"] },
	{ layer: "codec", imports: ["ports"] },
	{ layer: "random", imports: ["ports"] },
	{ layer: "probe", imports: ["ports", "domain"] },
	{
		layer: "application",
		imports: [
			"mechanism",
			"clock",
			"codec",
			"random",
			"probe",
			"ports",
			"domain",
		],
	},
	{
		layer: "testing",
		imports: ["mechanism", "clock", "codec", "ports", "domain"],
	},
];
const ASYNC_ROUTINE = /\basync\s+(?:function\b|\(|\w+\s*[(<])|\.then\(/;
const MUTABLE_STATE = [
	/^(?:export )?(?:let|var) /m,
	/^(?:export )?const \w+\s*(?::[^=]+)?=\s*(?:new (?:Map|Set|WeakMap|WeakSet)\b|\[\]|\{\})/m,
	/^\s+(?:(?:private|protected|public) )?static (?!readonly\b|async\b|get\b|set\b)\w+\s*[?!]?\s*[:=;]/m,
	/^\s+(?:(?:private|protected|public) )?static readonly \w+\s*(?::[^=]+)?=\s*(?:new (?:Map|Set|WeakMap|WeakSet)\b|\[\]|\{\})/m,
];
const CLASS = /^(?:export )?(?:abstract )?class \w+(?: extends (\w+))?/gm;

const OUTSIDE_THE_LAYERS = [".", "test-support"];

describe("core layering", () => {
	it("holds no folder without a rule", () => {
		const folders = new Set(coreSources().map((file) => file.layer));

		expect(Array.from(folders).sort()).toEqual(
			[
				...OUTSIDE_THE_LAYERS,
				...IMPORTS_BY_LAYER.map((row) => row.layer),
			].sort(),
		);
	});

	it.each(IMPORTS_BY_LAYER)("lets $layer import only $imports", (row) => {
		expect(importsOutside(row.layer, [row.layer, ...row.imports])).toEqual([]);
	});

	it("keeps every class in ports an error the ports name", () => {
		const classes = coreSources()
			.filter((file) => file.layer === "ports")
			.flatMap((file) =>
				Array.from(file.text.matchAll(CLASS)).map(
					([declaration]) => declaration,
				),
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
