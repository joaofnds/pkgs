/** Tells a client that asked for such notices to move to `address`, once it has sent an event. */
export class MoveAnnouncer {
	private isAsked = false;
	private isDue = false;

	constructor(private readonly address: string) {}

	request(chunk: Buffer) {
		if (chunk.includes("MAINT_NOTIFICATIONS")) this.isAsked = true;
		if (chunk.includes("XADD")) this.isDue = this.isAsked;

		return chunk;
	}

	reply(chunk: Buffer) {
		if (!this.isDue) return chunk;

		this.isDue = false;

		return Buffer.concat([
			chunk,
			Buffer.from(`>4\r\n+MOVING\r\n:1\r\n:15\r\n+${this.address}\r\n`),
		]);
	}
}
