import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { folderOf, Library, libraries } from "./libraries.ts";
import { ReleaseRefusedError } from "./release-refused-error.ts";
import { runCommand } from "./run-command.ts";

const PACK_TIMEOUT_MS = 30_000;
const CHECKSUMS = "SHA256SUMS";

export class ReleaseArchives {
	constructor(private readonly directory: string) {}

	async pack(): Promise<void> {
		const checksums = await Promise.all(
			libraries.map((library) => this.packOne(library)),
		);

		await writeFile(
			join(this.directory, CHECKSUMS),
			checksums.map((checksum) => `${checksum}\n`).join(""),
		);
	}

	async packed(library: Library): Promise<string> {
		const archive = await archiveOf(library);
		const checksums = await readFile(join(this.directory, CHECKSUMS), "utf8");
		const checksum = await this.checksumOf(archive);
		if (!checksums.split("\n").includes(checksum)) {
			throw new ReleaseRefusedError(
				`${archive} is not the archive that was packed`,
			);
		}

		return join(this.directory, archive);
	}

	private async packOne(library: Library): Promise<string> {
		await runCommand(
			"bun",
			["pm", "pack", "--ignore-scripts", "--destination", this.directory],
			{ cwd: folderOf(library), timeout: PACK_TIMEOUT_MS },
		);

		return this.checksumOf(await archiveOf(library));
	}

	private async checksumOf(archive: string): Promise<string> {
		const bytes = await readFile(join(this.directory, archive));

		return `${createHash("sha256").update(bytes).digest("hex")}  ${archive}`;
	}
}

async function archiveOf(library: Library): Promise<string> {
	const manifest = await readFile(
		join(folderOf(library), "package.json"),
		"utf8",
	);

	return `joaofnds-${library}-${JSON.parse(manifest).version}.tgz`;
}
