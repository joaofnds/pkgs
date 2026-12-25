import { FakeServerState } from "@joaofnds/flume/adapter/testing";

export class KeepsStoppedBroadcastGroups extends FakeServerState {
	override leavePosition(): void {}
}
