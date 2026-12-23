import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";

export class PublishedMessage {
	constructor(
		readonly destination: Topic | SubscriptionAddress,
		readonly body: Bytes,
	) {}
}
