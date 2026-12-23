import { Clock } from "@joaofnds/flume";
import { InfoReply } from "./info-reply";
import { ReadOnlyServerError } from "./read-only-server-error";
import { ServerUnresponsiveError } from "./server-unresponsive-error";

/** What the check uses of a connection. A reading connection answers in bytes. */
export interface CheckedConnection {
	info(section: string): Promise<{ toString(): string }>;
}

/**
 * Rejects with `ReadOnlyServerError` when the server refuses writes as a
 * replica. A failover can leave a connection open to the primary it demoted,
 * which would refuse every write from then on.
 */
export async function requireWritable(
	connection: CheckedConnection,
): Promise<void> {
	const reply = await connection.info("replication");
	const replication = new InfoReply(reply.toString());
	if (
		replication.field("role") === "slave" &&
		replication.field("slave_read_only") === "1"
	)
		throw new ReadOnlyServerError();
}

/**
 * Rejects with `ServerUnresponsiveError` too, once the server has left the
 * question unanswered for `answerWithinMs`. The driver sets no such limit on
 * a connection the service writes to, since it counts each write as life.
 */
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
