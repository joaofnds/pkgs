import { Clock } from "@joaofnds/flume";

import { InfoReply } from "./info-reply";
import { LoadingServerError } from "./loading-server-error";
import { CheckedConnection, requireWritable } from "./require-writable";
import { ServerUnresponsiveError } from "./server-unresponsive-error";

export async function requireServingWithin(
	answerWithinMs: number,
	{
		connection,
		clock,
	}: { readonly connection: CheckedConnection; readonly clock: Clock },
): Promise<void> {
	const unanswered = Promise.withResolvers<never>();
	const cancel = clock.after(answerWithinMs, () =>
		unanswered.reject(new ServerUnresponsiveError(answerWithinMs)),
	);
	const serving = Promise.all([
		requireWritable(connection),
		requireLoaded(connection),
	]);

	try {
		await Promise.race([serving, unanswered.promise]);
	} finally {
		cancel();
	}
}

async function requireLoaded(connection: CheckedConnection): Promise<void> {
	const reply = await connection.info("persistence");
	const persistence = new InfoReply(reply.toString());
	if (persistence.maybeField("loading") === "1") throw new LoadingServerError();
}
