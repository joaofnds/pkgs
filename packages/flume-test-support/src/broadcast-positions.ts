import { InstancePosition } from "@joaofnds/flume";

export interface BroadcastPositions {
	has(position: InstancePosition): Promise<boolean>;
}
