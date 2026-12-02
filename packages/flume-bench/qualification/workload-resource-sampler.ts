import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { resources } from "./workload-environment";

export interface ResourceRequest {
	pids: number[];
	backend: "redis" | "nats";
	replicated: boolean;
}
export type ResourceReply =
	{ measured: Awaited<ReturnType<typeof resources>> } | { failure: string };
export class ResourceSampleError extends Error {}
// Starting a process blocks the calling thread for a time that grows with its memory,
// so the sampler starts lsof and docker on a worker, away from the paced offer loop.
export class ResourceSampler {
	readonly #worker: Worker;
	readonly #target: Omit<ResourceRequest, "pids">;
	readonly #deadlineMs: number;
	readonly #ended: Promise<never>;
	#measuring = false;
	#failure: { cause: unknown } | undefined;
	constructor(
		entry: string,
		target: Omit<ResourceRequest, "pids">,
		deadlineMs: number,
	) {
		this.#worker = new Worker(entry);
		this.#target = target;
		this.#deadlineMs = deadlineMs;
		this.#ended = new Promise<never>((_, reject) => {
			this.#worker.on("error", (cause) => {
				reject(this.#fail(cause));
			});
			this.#worker.on("exit", (code) => {
				reject(
					this.#fail(
						new ResourceSampleError(`the resource worker exited with ${code}`),
					),
				);
			});
		});
		// A worker that ends while idle would otherwise crash the run before its cleanup.
		this.#ended.catch(() => undefined);
	}
	async measure(pids: number[]) {
		if (this.#failure) throw this.#failure.cause;

		const request: ResourceRequest = { pids, ...this.#target };
		assert.ok(!this.#measuring, "one resource sample at a time");
		this.#measuring = true;
		let timer: NodeJS.Timeout | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				const late = `no resource sample within ${this.#deadlineMs} ms`;
				reject(this.#fail(new ResourceSampleError(late)));
			}, this.#deadlineMs);
		});
		this.#worker.postMessage(request);
		const [reply]: ResourceReply[] = await Promise.race([
			once(this.#worker, "message"),
			this.#ended,
			deadline,
		]).finally(() => {
			clearTimeout(timer);
			this.#measuring = false;
		});

		if ("failure" in reply) throw new ResourceSampleError(reply.failure);
		return reply.measured;
	}
	async close() {
		await this.#worker.terminate();
	}
	async [Symbol.asyncDispose]() {
		await this.close();
	}
	// A sampler that failed once never measures again, so a late reply cannot answer a later request.
	#fail(cause: unknown) {
		this.#failure ??= { cause };
		return this.#failure.cause;
	}
}
