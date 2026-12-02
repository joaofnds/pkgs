import { appendFileSync } from "node:fs";
import { join } from "node:path";

export const OBSERVATION_DIRECTORY = "FLUME_OBSERVATION_DIRECTORY";

export function recordObservation(observation: object): void {
	const line = JSON.stringify(observation);
	console.log(line);

	const directory = process.env[OBSERVATION_DIRECTORY];
	if (directory)
		appendFileSync(join(directory, `${process.pid}.jsonl`), `${line}\n`);
}
