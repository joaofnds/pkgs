import { ReleaseRefusedError } from "./release-refused-error.ts";

export function requiredEnv(name: string): string {
	const value = process.env[name];
	if (!value) throw new ReleaseRefusedError(`missing ${name}`);

	return value;
}
