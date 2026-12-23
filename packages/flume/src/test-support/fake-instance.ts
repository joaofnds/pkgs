import { Clock } from "../ports/clock";
import { FlumeInstance } from "../ports/flume-instance";
import { FakeRandom } from "../testing/fake-random";

export function fakeInstance(clock: Clock): FlumeInstance {
	return { id: "0000000000000001", clock, random: new FakeRandom() };
}
