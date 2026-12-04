export class UnsupportedRedisServerError extends Error {
	readonly server: string;
	readonly version?: string;

	constructor(props: { server: string; version?: string }) {
		const release =
			props.version === undefined
				? `a ${props.server} server that reports no release number`
				: `${props.server} ${props.version}`;
		super(`${release} is older than the Redis or Valkey 7.2 flume needs`);
		this.name = "UnsupportedRedisServerError";
		this.server = props.server;
		this.version = props.version;
	}
}
