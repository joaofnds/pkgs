import { FaultProxy } from "@joaofnds/flume-test-support";

export function dropRedialRepliesAfter(
	proxy: FaultProxy,
	command: string,
): Promise<void> {
	const dropped = Promise.withResolvers<void>();

	proxy.filterConnections(() => {
		let sent = false;

		return {
			request: (chunk) => {
				sent ||= chunk.includes(command);

				return chunk;
			},
			reply: (chunk) => {
				if (!sent) return chunk;

				dropped.resolve();

				return Buffer.alloc(0);
			},
		};
	});

	return dropped.promise;
}
