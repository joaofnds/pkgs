import { Topic } from "../domain/topic";
import { Bytes } from "./codec";
import { PublishReservation, PublishWindow } from "./publish-window";

export interface Publisher {
	readonly publishWindow?: PublishWindow;
	publish(
		topic: Topic,
		body: Bytes,
		staged?: PublishReservation,
	): Promise<void>;
}
