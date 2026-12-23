import { SpyJetStreamDelivery } from "./spy-jet-stream-delivery";
import { StubArrivingPull } from "./stub-arriving-pull";

export function arrivedPull(
	delivery = new SpyJetStreamDelivery(),
): StubArrivingPull {
	return new StubArrivingPull(Promise.resolve(delivery));
}
