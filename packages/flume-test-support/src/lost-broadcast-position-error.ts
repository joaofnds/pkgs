import { InstancePosition } from "@joaofnds/flume";

/** A live instance lost its broadcast position during a run, which removes positions only of instances that stopped showing activity. */
export class LostBroadcastPositionError extends Error {
	constructor(readonly position: InstancePosition) {
		super(
			`instance ${position.instanceId} lost its broadcast position for ${position.subscription.name} on ${position.subscription.topic.name}`,
		);
		this.name = "LostBroadcastPositionError";
	}
}
