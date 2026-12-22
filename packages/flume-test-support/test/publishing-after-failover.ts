import { EventId } from "@joaofnds/flume";
import { FailoverControls } from "../src/failover-scenario";

/** The controls with each emit published once the failover is over going through `publish`, which gets a call to the broker's own publish. */
export function publishingAfterFailover(
	controls: FailoverControls,
	publish: (stored: () => Promise<void>, eventId: EventId) => Promise<void>,
): FailoverControls {
	let failedOver = false;

	return {
		...controls,
		broker: (role) => (instance) => {
			const broker = controls.broker(role)(instance);
			const own = broker.publish.bind(broker);
			broker.publish = async (topic, body, eventId) => {
				const stored = () => own(topic, body, eventId);
				return failedOver ? publish(stored, eventId) : stored();
			};
			return broker;
		},
		failover: async () => {
			await controls.failover();
			failedOver = true;
		},
	};
}
