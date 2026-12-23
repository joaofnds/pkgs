import { FakeRandom } from "../testing/fake-random";

export class ShortRandom extends FakeRandom {
	override bytes(): Uint8Array {
		return Uint8Array.of(1);
	}
}
