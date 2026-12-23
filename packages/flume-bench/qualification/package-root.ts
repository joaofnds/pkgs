import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PackageManifest {
	readonly name: string;
	readonly version: string;
}

/** Finds the package as `from` loads it, since a transitive package can be installed more than once and only that copy ran. */
export function packageRoot(
	name: string,
	{ from }: { readonly from?: string } = {},
): string {
	let current = dirname(
		require.resolve(name, from ? { paths: [from] } : undefined),
	);

	while (nameAt(current) !== name) {
		const parent = dirname(current);

		assert.notEqual(current, parent, `package metadata of ${name} missing`);
		current = parent;
	}

	return current;
}

export function packageManifest(root: string): PackageManifest {
	const manifest = parseManifest(root);

	assert.ok(
		typeof manifest === "object" &&
			manifest !== null &&
			"name" in manifest &&
			typeof manifest.name === "string" &&
			"version" in manifest &&
			typeof manifest.version === "string",
		`package metadata at ${root} names no version`,
	);

	return { name: manifest.name, version: manifest.version };
}

function parseManifest(directory: string): unknown {
	const file = join(directory, "package.json");
	return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

function nameAt(directory: string): unknown {
	const manifest = parseManifest(directory);

	return typeof manifest === "object" && manifest !== null && "name" in manifest
		? manifest.name
		: undefined;
}
