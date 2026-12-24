/** Turns each answer to a ping into the refusal a Redis user without `PING` gets. */
export class PingRefuser {
	private readonly PONG = Buffer.from("+PONG\r\n");
	private readonly REFUSAL = Buffer.from("-NOPERM no permission for ping\r\n");

	request(chunk: Buffer) {
		return chunk;
	}

	reply(chunk: Buffer) {
		return chunk.equals(this.PONG) ? this.REFUSAL : chunk;
	}
}
