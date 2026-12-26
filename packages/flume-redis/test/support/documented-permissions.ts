import { readFileSync } from "node:fs";
import { join } from "node:path";

const README = join(import.meta.dirname, "..", "..", "README.md");
const EXAMPLE = /ACL SETUSER \S+ on >\S+ ([^`]+)/;

export function documentedPermissions(): string[] {
	const example = EXAMPLE.exec(readFileSync(README, "utf8"));
	if (example === null) throw new Error("the README shows no ACL SETUSER");

	return example[1].split(/[\s\\]+/).filter((rule) => rule !== "");
}
