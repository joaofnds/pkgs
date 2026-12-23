import { Pull } from "../pull-source";
import { ScriptedPulls } from "./scripted-pulls";
import { StubEndedPull } from "./stub-ended-pull";

export function redriveOf(
	script: Pull[] = [],
	log: string[] = [],
): ScriptedPulls {
	return new ScriptedPulls(script, log, "redrive", () => new StubEndedPull());
}
