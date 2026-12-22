import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import { FaultUnderLoadControls } from "../src/fault-under-load-scenario";

/** Connects to `server`, and resolves `refused` once the broker refuses a publish. */
export function refusalsObserved(
	server: FakeServer,
	refused: PromiseWithResolvers<void>,
	connected: FakeBroker[],
): FaultUnderLoadControls["broker"] {
	return (instance) => {
		const broker = server.connect(instance);
		const publish = broker.publish.bind(broker);
		broker.publish = (...args) =>
			publish(...args).catch((error: unknown) => {
				refused.resolve();
				throw error;
			});
		connected.push(broker);
		return broker;
	};
}
