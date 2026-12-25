import { TopologyEndReason } from "../application/topology-end";

export class ScriptedEnding {
	private answer = Promise.withResolvers<TopologyEndReason>();
	reads = 0;

	readonly read = (): Promise<TopologyEndReason> => {
		this.reads += 1;

		return this.answer.promise;
	};

	answers(reason: TopologyEndReason): void {
		this.answer.resolve(reason);
	}

	failsOnce(cause: unknown): void {
		const answer = this.answer;

		this.answer = Promise.withResolvers<TopologyEndReason>();
		answer.reject(cause);
	}
}
