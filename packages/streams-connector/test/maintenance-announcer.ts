/** Announces with each answer of Redis that a shard migrates. */
export class MaintenanceAnnouncer {
	private readonly MIGRATING = Buffer.from(">2\r\n+MIGRATING\r\n:1\r\n");

	request(chunk: Buffer) {
		return chunk;
	}

	reply(chunk: Buffer) {
		return Buffer.concat([chunk, this.MIGRATING]);
	}
}
