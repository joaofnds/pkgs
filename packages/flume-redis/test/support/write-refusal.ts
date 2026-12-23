import { TopologyWriteRefusedError } from "@joaofnds/flume";

export function writeRefusal(call: Promise<unknown>): Promise<unknown> {
	return call.then(
		() => "resolved",
		(error: unknown) =>
			error instanceof TopologyWriteRefusedError ? error.reason : error,
	);
}
