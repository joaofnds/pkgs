export async function fails(): Promise<never> {
	throw new Error("charge declined");
}
