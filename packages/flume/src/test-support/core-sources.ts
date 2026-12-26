import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");

export interface SourceFile {
	readonly path: string;
	readonly layer: string;
	readonly text: string;
}

export function coreSources(): SourceFile[] {
	return readdirSync(SRC, { recursive: true, encoding: "utf8" })
		.filter(
			(path) => /\.(ts|js)$/.test(path) && !/\.test(-d)?\.(ts|js)$/.test(path),
		)
		.map((path) => ({
			path,
			layer: path.includes("/") ? path.split("/")[0] : ".",
			text: readFileSync(join(SRC, path), "utf8"),
		}));
}
