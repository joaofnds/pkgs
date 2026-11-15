export class InvalidSocketTimeoutError extends Error {
	readonly socketTimeout: number;
	readonly readTimeout: number;

	constructor(props: { socketTimeout: number; readTimeout: number }) {
		super(
			`redis.socket.socketTimeout must be 0 or an integer from twice readTimeout (${2 * props.readTimeout} ms) to 2147483647 ms, got ${props.socketTimeout}`,
		);
		this.name = "InvalidSocketTimeoutError";
		this.socketTimeout = props.socketTimeout;
		this.readTimeout = props.readTimeout;
	}
}
