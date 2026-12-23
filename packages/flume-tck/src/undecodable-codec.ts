import { Bytes, Codec, JsonCodec, PermanentFailure } from "@joaofnds/flume";

export class UndecodableCodec implements Codec {
	private readonly json = new JsonCodec();

	encodeInto(value: unknown, destination: Bytes): number {
		return this.json.encodeInto(value, destination);
	}

	decode(): never {
		throw new PermanentFailure("the payload cannot be decoded");
	}
}
