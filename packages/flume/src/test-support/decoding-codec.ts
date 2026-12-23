import { JsonCodec } from "../index";

export class DecodingCodec extends JsonCodec {
	constructor(private readonly decoded: () => unknown) {
		super();
	}

	override decode(): unknown {
		return this.decoded();
	}
}
