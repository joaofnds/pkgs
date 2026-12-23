import { type Bytes, JsonCodec } from "../index";
import { FakeClock } from "../testing/fake-clock";

export class SlowCodec extends JsonCodec {
	constructor(
		private readonly clock: FakeClock,
		private readonly encodeMs: number,
	) {
		super();
	}

	override encodeInto(value: unknown, destination: Bytes): number {
		this.clock.advance(this.encodeMs);

		return super.encodeInto(value, destination);
	}
}
