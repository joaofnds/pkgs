import { ParkingAddress } from "../domain/parking-address";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";

export class PublishedMessage {
	constructor(
		readonly destination: Topic | ParkingAddress,
		readonly body: Bytes,
	) {}
}
