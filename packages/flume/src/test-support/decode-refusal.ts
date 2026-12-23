export function decodeRefusal(decode: () => unknown): unknown {
	try {
		decode();
	} catch (error) {
		return error;
	}
	throw new Error("decoded without a refusal");
}
