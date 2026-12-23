import { PublishRefusedError } from "@joaofnds/flume";

export function refusedForMemory(rejection: unknown): false {
	if (rejection instanceof PublishRefusedError && rejection.reason === "memory")
		return false;

	throw rejection;
}
