import { PublishRefusedError } from "@joaofnds/flume";

/**
 * Waits for two round trips on the connection a trim shares with the test.
 * The server answers one connection in order, so the first reply lands
 * behind the trim's claim of its key and the second behind the command the
 * claim's reply sends next.
 */
export function refusedForMemory(rejection: unknown): false {
	if (rejection instanceof PublishRefusedError && rejection.reason === "memory")
		return false;
	throw rejection;
}
