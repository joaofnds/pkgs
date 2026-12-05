import { describe, expect, it } from "bun:test";
import { AcknowledgementBatch } from "./acknowledgement-batch";

class ScriptedServer {
	readonly sent: string[][] = [];
	private readonly replies: PromiseWithResolvers<void>[] = [];

	readonly send = (ids: readonly string[]): Promise<void> => {
		this.sent.push([...ids]);
		const reply = Promise.withResolvers<void>();
		this.replies.push(reply);
		return reply.promise;
	};

	answer(): void {
		this.replies.shift()?.resolve();
	}

	refuse(error: Error): void {
		this.replies.shift()?.reject(error);
	}
}

async function settled(promise: Promise<void>): Promise<string> {
	return promise.then(
		() => "acknowledged",
		(error: Error) => error.message,
	);
}

describe(AcknowledgementBatch, () => {
	it("sends the first acknowledgement at once", () => {
		const server = new ScriptedServer();
		const batch = new AcknowledgementBatch(server.send);

		void batch.acknowledge("1-0");

		expect(server.sent).toEqual([["1-0"]]);
	});

	it("gathers the acknowledgements made while a batch is in flight into the next one", async () => {
		const server = new ScriptedServer();
		const batch = new AcknowledgementBatch(server.send);
		const acknowledgements = ["1-0", "2-0", "3-0"].map((id) =>
			batch.acknowledge(id),
		);

		server.answer();
		await acknowledgements[0];
		server.answer();
		await Promise.all(acknowledgements);

		expect(server.sent).toEqual([["1-0"], ["2-0", "3-0"]]);
	});

	it("settles each acknowledgement with the outcome of its own batch", async () => {
		const server = new ScriptedServer();
		const batch = new AcknowledgementBatch(server.send);
		const first = settled(batch.acknowledge("1-0"));
		const second = settled(batch.acknowledge("2-0"));

		server.refuse(new Error("connection lost"));
		await first;
		server.answer();

		expect([await first, await second]).toEqual([
			"connection lost",
			"acknowledged",
		]);
	});

	it("sends an acknowledgement made after the last batch settled at once", async () => {
		const server = new ScriptedServer();
		const batch = new AcknowledgementBatch(server.send);
		const first = batch.acknowledge("1-0");
		server.answer();
		await first;

		void batch.acknowledge("2-0");

		expect(server.sent).toEqual([["1-0"], ["2-0"]]);
	});
});
