import { resolve } from "node:path";

import { ReleaseRefusedError } from "./release-refused-error.ts";

export const libraries = ["flume", "flume-redis", "flume-nats"] as const;

export type Library = (typeof libraries)[number];

export function libraryOf(project: string): Library {
	const library = libraries.find((name) => project === `@joaofnds/${name}`);
	if (library === undefined) {
		throw new ReleaseRefusedError(`${project} is no flume library`);
	}

	return library;
}

export function folderOf(library: Library): string {
	return resolve(import.meta.dirname, "../../packages", library);
}
