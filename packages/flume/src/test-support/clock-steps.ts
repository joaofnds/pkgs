import { FakeClock } from "../testing/fake-clock";
import { elapse } from "./elapse";

export async function advanceInSteps(
	clock: FakeClock,
	{ steps, stepMs }: { readonly steps: number; readonly stepMs: number },
): Promise<void> {
	for (let step = 0; step < steps; step += 1) await elapse(clock, stepMs);
}
