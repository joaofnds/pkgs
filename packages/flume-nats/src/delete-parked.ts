import { StreamAPI } from "@nats-io/jetstream";

export interface ParkingStreams extends Pick<StreamAPI, "deleteMessage"> {
	getMessage(
		stream: string,
		query: { readonly seq: number },
	): Promise<object | null>;
}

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
