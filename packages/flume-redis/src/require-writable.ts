import { Clock } from "@joaofnds/flume";
import { InfoReply } from "./info-reply";
import { ReadOnlyServerError } from "./read-only-server-error";
import { ServerUnresponsiveError } from "./server-unresponsive-error";

export interface CheckedConnection {
	info(section: string): Promise<{ toString(): string }>;
}

export async function requireWritable(
	connection: CheckedConnection,
): Promise<void> {
	const reply = await connection.info("replication");
	const replication = new InfoReply(reply.toString());
	if (
		replication.maybeField("role") === "slave" &&
		replication.maybeField("slave_read_only") === "1"
	) {
		throw new ReadOnlyServerError();
	}
}

export async function requireWritableWithin(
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

	try {
		await Promise.race([requireWritable(connection), unanswered.promise]);
	} finally {
		cancel();
	}
}
