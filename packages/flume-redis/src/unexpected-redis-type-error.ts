export class UnexpectedRedisTypeError extends Error {
	constructor(
		readonly key: string,
		readonly type: string,
		cause?: unknown,
	) {
		super(`${key} holds a ${type} where flume keeps a stream`, { cause });
		this.name = "UnexpectedRedisTypeError";
	}
}
