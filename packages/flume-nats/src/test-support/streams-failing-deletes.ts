import { ParkingStreams } from "../delete-parked";

export function streamsFailingDeletes(
	failure: Error,
	getMessage: () => Promise<object | null>,
): ParkingStreams {
	return {
		deleteMessage: async () => {
			throw failure;
		},
		getMessage,
	};
}
