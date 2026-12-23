import { Pull } from "../../src/nats-consumer";

/** What a pull brings before it ends, each added to `bodies` as it arrives. */
export async function deliveredBodies(
	pull: Pull,
	bodies: string[] = [],
): Promise<string[]> {
	for await (const delivery of pull)
		bodies.push(new TextDecoder().decode(delivery.data));
	return bodies;
}
