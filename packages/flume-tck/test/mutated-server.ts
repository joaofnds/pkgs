import { FakeServerState } from "@joaofnds/flume/adapter/testing";
import { FakeServer } from "@joaofnds/flume/testing";

export class MutatedServer extends FakeServer {
	override readonly state: FakeServerState;

	constructor(state: FakeServerState) {
		super();
		this.state = state;
	}
}
