export class ServerTimeMissingError extends Error {
	constructor(readonly stream: string) {
		super(`stream info for \`${stream}\` carries no server time`);
		this.name = "ServerTimeMissingError";
	}
}
