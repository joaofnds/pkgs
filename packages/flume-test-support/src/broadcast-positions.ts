import { InstancePosition } from "@joaofnds/flume/adapter";

export interface BroadcastPositions {
	has(position: InstancePosition): Promise<boolean>;
}
