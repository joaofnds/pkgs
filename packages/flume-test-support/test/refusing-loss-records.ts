import { Bytes, EventId, RetentionSweep, Topic } from "@joaofnds/flume";
import { ForwardingBroker } from "./forwarding-broker";

/** Refuses to record every loss, as a server at its memory limit does. */
export class RefusingLossRecords extends ForwardingBroker {
	override get retention(): RetentionSweep {
		const { retention } = this.inner;
		return {
			sweep: (sweep) => retention.sweep(sweep),
			gaps: (topic) => retention.gaps(topic),
			backlog: (topic) => retention.backlog(topic),
			lost: () => Promise.reject(new Error("OOM command not allowed")),
			observePositions: (topic) => retention.observePositions(topic),
			deleteInstancePosition: (position) =>
				retention.deleteInstancePosition(position),
		};
	}

	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		return this.inner.publish(topic, body, eventId);
	}
}
