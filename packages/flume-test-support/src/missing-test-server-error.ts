export class MissingTestServerError extends Error {
	readonly scheme: string;
	readonly worker: number;

	constructor(props: { readonly scheme: string; readonly worker: number }) {
		super(
			`no ${props.scheme} server was started for test worker ${props.worker}`,
		);
		this.name = "MissingTestServerError";
		this.scheme = props.scheme;
		this.worker = props.worker;
	}
}
