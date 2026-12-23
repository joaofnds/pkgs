export interface ProbeLogger {
	info(
		event: string,
		fields: Record<string, unknown>,
	): void | PromiseLike<void>;
	warn(
		event: string,
		fields: Record<string, unknown>,
	): void | PromiseLike<void>;
	error(
		event: string,
		fields: Record<string, unknown>,
	): void | PromiseLike<void>;
}
