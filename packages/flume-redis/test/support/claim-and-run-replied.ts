/** The server answers one connection in order, so the first reply lands behind the trim's claim of its key and the second behind the command the claim's reply sends next. */
export async function claimAndRunReplied(connection: {
	ping(): Promise<unknown>;
}): Promise<void> {
	await connection.ping();
	await connection.ping();
}
