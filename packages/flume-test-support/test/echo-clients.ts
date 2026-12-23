import { EchoClient } from "./echo-client";

export class EchoClients {
	private readonly clients: EchoClient[] = [];

	async connect(url: string): Promise<EchoClient> {
		const client = await EchoClient.connect(url);

		this.clients.push(client);

		return client;
	}

	destroy(): void {
		for (const client of this.clients.splice(0)) client.destroy();
	}
}
