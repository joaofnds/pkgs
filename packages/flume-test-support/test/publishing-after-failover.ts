import { EmittedEvent } from "@joaofnds/flume";

import { FailoverControls } from "../src/failover-scenario";

export function publishingAfterFailover(
	controls: FailoverControls,
	publish: (stored: () => Promise<void>, event: EmittedEvent) => Promise<void>,
): FailoverControls {
	let failedOver = false;
	return {
		...controls,
		broker: (role) => (instance) => {
			const broker = controls.broker(role)(instance);
			const own = broker.publish.bind(broker);

			broker.publish = async (topic, body, eventId) => {
				const stored = () => own(topic, body, eventId);
				return failedOver ? publish(stored, { topic, eventId }) : stored();
			};

			return broker;
		},
		failover: async () => {
			await controls.failover();
			failedOver = true;
		},
	};
}
