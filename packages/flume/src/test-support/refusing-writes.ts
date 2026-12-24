import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { FakeTopologyStore, UNGUARDED } from "../testing/fake-topology-store";
import { fakeInstance } from "./fake-instance";

export function refusingWrites(
	server: FakeServer,
	refusal: TopologyWriteRefusedError,
): FakeTopologyStore {
	return new FakeTopologyStore(server, fakeInstance(new FakeClock()), {
		...UNGUARDED,
		write: async () => {
			throw refusal;
		},
	});
}
