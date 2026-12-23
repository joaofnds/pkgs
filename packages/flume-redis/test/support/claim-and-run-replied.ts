/** After one reply, only the trim's claim of its key is known to have run, and not the command that follows it. */
export async function claimAndRunReplied(connection: {
	ping(): Promise<unknown>;
}): Promise<void> {
	await connection.ping();
	await connection.ping();
}
