import { FakeServer } from "@joaofnds/flume/testing";

export class KeepsStoppedBroadcastGroups extends FakeServer {
	override leavePosition(): void {}
}
