import { JsonCodec } from "../index";

export class MiscountingCodec extends JsonCodec {
	constructor(private readonly reported: number) {
		super();
	}

	override encodeInto(): number {
		return this.reported;
	}
}
