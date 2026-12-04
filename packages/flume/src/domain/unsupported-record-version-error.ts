export class UnsupportedRecordVersionError extends Error {
	constructor(readonly version: number) {
		super(`unsupported record entry version ${version}`);
		this.name = "UnsupportedRecordVersionError";
	}
}
