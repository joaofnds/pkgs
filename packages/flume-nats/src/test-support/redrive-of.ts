import { Pull } from "../pull-source";
import { SpyPulls } from "./spy-pulls";
import { StubEndedPull } from "./stub-ended-pull";

export function redriveOf(script: Pull[] = [], log: string[] = []): SpyPulls {
	return new SpyPulls(script, log, "redrive", () => new StubEndedPull());
}
