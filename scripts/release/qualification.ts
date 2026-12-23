import assert from "node:assert/strict";
import { isLibrary, Library } from "./libraries.ts";
import { Manifest, manifestOf } from "./manifest.ts";
import { field, list, record, text } from "./record-fields.ts";

export interface Archive extends Manifest {
	readonly digest: string;
}

/** What CI records about the archives it qualified for release. */
export interface Qualification {
	readonly revision: string;
	readonly run: string;
	readonly attempt: string;
	readonly versions: Readonly<Record<string, string>>;
	readonly candidates: readonly Library[];
	readonly archives: readonly Archive[];
	readonly passed: readonly string[];
}

export function parseQualification(json: string): Qualification {
	const value: unknown = JSON.parse(json);

	return {
		revision: text(value, "revision"),
		run: text(value, "run"),
		attempt: text(value, "attempt"),
		versions: versionsOf(field(value, "versions")),
		candidates: list(value, "candidates").map(candidateOf),
		archives: list(value, "archives").map(archiveOf),
		passed: list(value, "passed").map(gateOf),
	};
}

function versionsOf(value: unknown): Readonly<Record<string, string>> {
	const names = Object.keys(record(value, "versions"));

	return Object.fromEntries(names.map((name) => [name, text(value, name)]));
}

function candidateOf(name: unknown): Library {
	assert.ok(
		typeof name === "string" && isLibrary(name),
		"unknown qualification candidate",
	);

	return name;
}

function archiveOf(value: unknown): Archive {
	return { ...manifestOf(value), digest: text(value, "digest") };
}

function gateOf(gate: unknown): string {
	assert.ok(typeof gate === "string", "passed gate is not text");

	return gate;
}
