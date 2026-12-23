import { declines } from "./declines";
import { Fault } from "./fault";

export function declinesDuring(fault: Fault): () => Promise<void> {
	return async () => {
		if (fault.present) await declines();
	};
}
