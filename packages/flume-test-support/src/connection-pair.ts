import net from "node:net";

export class ConnectionPair {
	readonly client: net.Socket;
	readonly upstream: net.Socket;
	silenced = false;

	constructor(props: {
		readonly client: net.Socket;
		readonly upstream: net.Socket;
	}) {
		this.client = props.client;
		this.upstream = props.upstream;
	}

	destroy(): void {
		this.client.destroy();
		this.upstream.destroy();
	}
}
