import { InstancePosition } from "@joaofnds/flume/adapter";

export class LostBroadcastPositionError extends Error {
	constructor(readonly position: InstancePosition) {
		super(
			`instance ${position.instanceId} lost its broadcast position for ${position.subscription.name} on ${position.subscription.topic.name}`,
		);
		this.name = "LostBroadcastPositionError";
	}
}
