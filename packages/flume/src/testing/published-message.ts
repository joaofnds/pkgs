import { Envelope } from "../domain/envelope";
import { Topic } from "../domain/topic";
import { Bytes, Codec } from "../ports/codec";

export class PublishedMessage {
	constructor(
		readonly topic: Topic,
		readonly body: Bytes,
		private readonly codec: Codec,
	) {}

	get id(): string {
		return Envelope.parse(this.body).id.value;
	}

	get payload(): unknown {
		return this.codec.decode(Envelope.parse(this.body).payload);
	}
}
