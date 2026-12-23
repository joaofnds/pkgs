import { RetentionSweepDecorator } from "../src/retention-sweep-decorator";

export class UnrecordedLosses extends RetentionSweepDecorator {
	override lost(): Promise<void> {
		return Promise.reject(new Error("OOM command not allowed"));
	}
}
