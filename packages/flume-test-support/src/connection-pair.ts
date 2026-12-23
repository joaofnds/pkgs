import net from "node:net";

export class ConnectionPair {
	readonly client: net.Socket;
	readonly upstream: net.Socket;
	private muted = false;

	constructor(props: {
		readonly client: net.Socket;
		readonly upstream: net.Socket;
	}) {
		this.client = props.client;
		this.upstream = props.upstream;
	}

	get silenced(): boolean {
		return this.muted;
	}

	silence(): void {
		this.muted = true;
	}

	destroy(): void {
		this.client.destroy();
		this.upstream.destroy();
	}
}
