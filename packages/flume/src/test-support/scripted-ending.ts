import { TopologyEndReason } from "../application/topology-end";

export class ScriptedEnding {
	private readonly answer = Promise.withResolvers<TopologyEndReason>();
	reads = 0;

	readonly read = (): Promise<TopologyEndReason> => {
		this.reads += 1;

		return this.answer.promise;
	};

	answers(reason: TopologyEndReason): void {
		this.answer.resolve(reason);
	}

	fails(cause: unknown): void {
		this.answer.reject(cause);
	}
}
