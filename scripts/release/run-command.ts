import {
	ExecFileOptionsWithStringEncoding,
	execFile,
} from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function runCommand(
	command: string,
	args: readonly string[],
	options: Omit<ExecFileOptionsWithStringEncoding, "encoding"> & {
		readonly timeout: number;
	},
): Promise<string> {
	const { stdout } = await exec(command, args, {
		...options,
		encoding: "utf8",
	});

	return stdout;
}
