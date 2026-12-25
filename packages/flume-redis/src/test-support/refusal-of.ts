import { EmittedEvent } from "@joaofnds/flume";
import { RedisMemoryGuard } from "../redis-memory-guard";

export function refusalOf(
	guard: RedisMemoryGuard,
	event: EmittedEvent,
): unknown {
	try {
		guard.refuse(event);
		return "admitted";
	} catch (refusal) {
		return refusal;
	}
}
