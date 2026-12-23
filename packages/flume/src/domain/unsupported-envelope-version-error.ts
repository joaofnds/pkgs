import { VERSION } from "./envelope-format";

export class UnsupportedEnvelopeVersionError extends Error {
	constructor(readonly version: number) {
		super(`unsupported envelope version ${version}, expected ${VERSION}`);
		this.name = "UnsupportedEnvelopeVersionError";
	}
}
