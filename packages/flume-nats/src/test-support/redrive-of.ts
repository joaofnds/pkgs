import { Pull } from "../nats-consumer";
import { EndedPull } from "./ended-pull";
import { ScriptedPulls } from "./scripted-pulls";

export function redriveOf(
	script: Pull[] = [],
	log: string[] = [],
): ScriptedPulls {
	return new ScriptedPulls(script, log, "redrive", () => new EndedPull());
}
