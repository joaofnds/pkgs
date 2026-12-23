import {
	FaultProxy,
	holdRedisRepliesAfter,
} from "@joaofnds/flume-test-support";

function isPublish(args: readonly string[]): boolean {
	return args[0] === "XADD" && args.includes("NOMKSTREAM");
}

export function holdPublishReplies(proxy: FaultProxy): Promise<void> {
	const sent = Promise.withResolvers<void>();

	proxy.filterConnections(() =>
		holdRedisRepliesAfter((args) => {
			if (!isPublish(args)) return false;

			sent.resolve();

			return true;
		}),
	);

	return sent.promise;
}
