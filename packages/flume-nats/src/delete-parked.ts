import { StreamAPI } from "@nats-io/jetstream";

export type ParkingStreams = Pick<StreamAPI, "deleteMessage" | "getMessage">;

export async function deleteParked(
	streams: ParkingStreams,
	stream: string,
	sequence: number,
): Promise<void> {
	try {
		await streams.deleteMessage(stream, sequence, false);
	} catch (cause) {
		const left = await streams
			.getMessage(stream, { seq: sequence })
			.catch(() => {
				throw cause;
			});
		if (left !== null) throw cause;
	}
}
