import { ArrivingPull } from "./arriving-pull";
import { SpyJetStreamDelivery } from "./spy-jet-stream-delivery";

export function arrivedPull(
	delivery = new SpyJetStreamDelivery(),
): ArrivingPull {
	return new ArrivingPull(Promise.resolve(delivery));
}
