import { EventId } from "@joaofnds/flume";
import { RedisMemoryGuard } from "../redis-memory-guard";

export function refusalOf(guard: RedisMemoryGuard, eventId: EventId): unknown {
	try {
		guard.refuse(eventId);
		return "admitted";
	} catch (refusal) {
		return refusal;
	}
}
