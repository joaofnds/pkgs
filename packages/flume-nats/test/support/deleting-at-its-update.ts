import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { NatsTopologyStore } from "../../src/nats-topology-store";
import { JetStreamInspector } from "./jetstream-inspector";
import { withStreamCalls } from "./with-stream-calls";

export function deletingAtItsUpdate(
	inspector: JetStreamInspector,
): NatsTopologyStore {
	const { streams } = inspector.manager;
	const session = inspector.replacing({
		manager: withStreamCalls(inspector.manager, {
			update: async (stream, config) => {
				await streams.delete(stream);

				return streams.update(stream, config);
			},
		}),
	});

	return new NatsTopologyStore({
		session: () => session,
		replicas: 1,
		instance: {
			id: "one",
			clock: new SystemClock(),
			random: new SystemRandom(),
		},
	});
}
