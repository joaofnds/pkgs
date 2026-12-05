import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";

const SRC = __dirname;
const IMPORT = /from "(\.[^"]+)"/g;
const ASYNC_ROUTINE = /\basync\s+(?:function\b|\(|\w+\s*[(<])/;
const MUTABLE_STATE = [
	/^(?:export )?(?:let|var) /m,
	/^(?:export )?const \w+\s*(?::[^=]+)?=\s*new (?:Map|Set|WeakMap|WeakSet)\b/m,
	/^\s+(?:(?:private|protected|public) )?static (?!readonly\b|async\b|get\b|set\b)\w+\s*[?!]?\s*[:=;]/m,
	/^\s+(?:(?:private|protected|public) )?static readonly \w+\s*(?::[^=]+)?=\s*new (?:Map|Set|WeakMap|WeakSet)\b/m,
];
const CLASS = /^(?:export )?(?:abstract )?class \w+(?: extends (\w+))?/gm;

interface SourceFile {
	readonly path: string;
	readonly layer: string;
	readonly text: string;
}

function sources(): SourceFile[] {
	return readdirSync(SRC, { recursive: true, encoding: "utf8" })
		.filter((path) => /\.(ts|js)$/.test(path) && !/\.test\.(ts|js)$/.test(path))
		.map((path) => ({
			path,
			layer: path.includes("/") ? path.split("/")[0] : ".",
			text: readFileSync(join(SRC, path), "utf8"),
		}));
}

function importedLayers(file: SourceFile): string[] {
	return [...file.text.matchAll(IMPORT)].map(([, specifier = ""]) => {
		const target = normalize(join(dirname(file.path), specifier));
		const path = relative(".", target);
		return path.includes("/") ? path.split("/")[0] : ".";
	});
}

function reachesOutside(layer: string, allowed: readonly string[]): string[] {
	return sources()
		.filter((file) => file.layer === layer)
		.flatMap((file) =>
			importedLayers(file)
				.filter((target) => !allowed.includes(target))
				.map((target) => `${file.path} imports ${target}/`),
		);
}

describe("core layering", () => {
	it("keeps the domain free of every other layer", () => {
		expect(reachesOutside("domain", ["domain"])).toEqual([]);
	});

	it("lets ports depend on the domain alone", () => {
		expect(reachesOutside("ports", ["ports", "domain"])).toEqual([]);
	});

	it("lets the mechanism adapters share depend on ports and the domain alone", () => {
		expect(
			reachesOutside("mechanism", ["mechanism", "ports", "domain"]),
		).toEqual([]);
	});

	it("keeps every class in ports an error the ports name", () => {
		const classes = sources()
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
			sources()
				.filter(
					(file) => file.layer === "ports" && ASYNC_ROUTINE.test(file.text),
				)
				.map((file) => file.path),
		).toEqual([]);
	});

	it("keeps no state shared across instances, at module level or in a static field", () => {
		expect(
			sources()
				.filter((file) => MUTABLE_STATE.some((form) => form.test(file.text)))
				.map((file) => file.path),
		).toEqual([]);
	});
});
