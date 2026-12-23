import { isLibrary, Library, packageName } from "./libraries.ts";
import { Manifest, manifestOf } from "./manifest.ts";
import { field, list, record, text } from "./record-fields.ts";
import { requireThat } from "./require-that.ts";

export interface Archive extends Manifest {
	readonly digest: string;
}

export interface Qualification {
	readonly revision: string;
	readonly run: string;
	readonly attempt: string;
	readonly versions: Readonly<Record<string, string>>;
	readonly candidates: readonly Library[];
	readonly archives: Readonly<Record<Library, Archive>>;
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
		archives: archivesOf(list(value, "archives").map(archiveOf)),
		passed: list(value, "passed").map(gateOf),
	};
}

function versionsOf(value: unknown): Readonly<Record<string, string>> {
	const names = Object.keys(record(value, "versions"));

	return Object.fromEntries(names.map((name) => [name, text(value, name)]));
}

function candidateOf(name: unknown): Library {
	requireThat(
		typeof name === "string" && isLibrary(name),
		"unknown qualification candidate",
	);

	return name;
}

function archivesOf(
	archives: readonly Archive[],
): Readonly<Record<Library, Archive>> {
	return {
		flume: archiveIn(archives, "flume"),
		"flume-redis": archiveIn(archives, "flume-redis"),
		"flume-nats": archiveIn(archives, "flume-nats"),
	};
}

function archiveIn(archives: readonly Archive[], library: Library): Archive {
	const archive = archives.find(({ name }) => name === packageName(library));
	requireThat(archive !== undefined, "incomplete qualification archives");

	return archive;
}

function archiveOf(value: unknown): Archive {
	return { ...manifestOf(value), digest: text(value, "digest") };
}

function gateOf(gate: unknown): string {
	requireThat(typeof gate === "string", "passed gate is not text");

	return gate;
}
