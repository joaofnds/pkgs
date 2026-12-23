import { InfoReply } from "./info-reply";
import { ReadOnlyServerError } from "./read-only-server-error";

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
