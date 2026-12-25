import { InfoReply } from "./info-reply";
import { ReadOnlyServerError } from "./read-only-server-error";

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
