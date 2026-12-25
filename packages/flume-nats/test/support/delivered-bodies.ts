import { Pull } from "../../src/pull-source";

export async function deliveredBodies(
	pull: Pull,
	bodies: string[] = [],
): Promise<string[]> {
	for await (const delivery of pull) {
		bodies.push(new TextDecoder().decode(delivery.data));
	}
	return bodies;
}
