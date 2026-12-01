import { inspect } from "node:util";

export function describeFailure(error: unknown): string {
	if (!(error instanceof SuppressedError)) return inspect(error);

	return [
		`${error.name}: ${error.message}`,
		`[error] ${describeFailure(error.error)}`,
		`[suppressed] ${describeFailure(error.suppressed)}`,
	].join("\n");
}

export function reportFailure(error: unknown) {
	console.error(describeFailure(error));
	process.exitCode = 1;
}
