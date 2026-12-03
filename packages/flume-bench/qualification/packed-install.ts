import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const libraryPackages = [
	"flume",
	"flume-redis",
	"flume-nats",
	"throughput",
] as const;
export const sha256 = (data: Buffer) =>
	createHash("sha256").update(data).digest("hex");
const packageRoot = (name: string) => resolve(__dirname, "../..", name);

export async function workspacePackage(name: string) {
	return JSON.parse(
		await readFile(join(packageRoot(name), "package.json"), "utf8"),
	) as { name: string; version: string };
}
