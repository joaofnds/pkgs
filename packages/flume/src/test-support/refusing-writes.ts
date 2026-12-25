import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { FakeClock } from "../testing/fake-clock";
import { FakeServerState } from "../testing/fake-server-state";
import { FakeTopologyStore, UNGUARDED } from "../testing/fake-topology-store";
import { fakeInstance } from "./fake-instance";

export function refusingWrites(
	server: FakeServerState,
	refusal: TopologyWriteRefusedError,
): FakeTopologyStore {
	return new FakeTopologyStore(server, fakeInstance(new FakeClock()), {
		...UNGUARDED,
		write: async () => {
			throw refusal;
		},
	});
}
