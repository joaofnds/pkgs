import { text } from "./record-fields.ts";

/** The part of a package's `package.json` a release compares. */
export interface Manifest {
	readonly name: string;
	readonly version: string;
}

export function parseManifest(json: string): Manifest {
	return manifestOf(JSON.parse(json));
}

export function manifestOf(value: unknown): Manifest {
	return { name: text(value, "name"), version: text(value, "version") };
}
