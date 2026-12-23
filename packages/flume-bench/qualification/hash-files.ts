import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export function filesUnder(folder: string): string[] {
	return readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map(({ parentPath, name }) => join(parentPath, name));
}

export function hashFiles(base: string, files: readonly string[]): string {
	const hash = createHash("sha256");

	for (const file of files.toSorted()) {
		const bytes = readFileSync(file);

		hash
			.update(JSON.stringify([relative(base, file), bytes.length]))
			.update(bytes);
	}

	return hash.digest("hex");
}
