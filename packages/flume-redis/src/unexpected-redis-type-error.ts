export class UnexpectedRedisTypeError extends Error {
	readonly key: string;
	readonly type: string;

	constructor(props: {
		readonly key: string;
		readonly type: string;
		readonly cause?: unknown;
	}) {
		super(`${props.key} holds a ${props.type} where flume keeps a stream`, {
			cause: props.cause,
		});
		this.key = props.key;
		this.type = props.type;
		this.name = "UnexpectedRedisTypeError";
	}
}
