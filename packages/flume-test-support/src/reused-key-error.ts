export class ReusedKeyError extends Error {
	readonly topic: string;
	readonly key: string;

	constructor(props: { readonly topic: string; readonly key: string }) {
		super(`ledger key ${props.key} was already emitted to ${props.topic}`);
		this.name = "ReusedKeyError";
		this.topic = props.topic;
		this.key = props.key;
	}
}
