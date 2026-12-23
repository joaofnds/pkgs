export class FrameTooLargeError extends Error {
	readonly size: number;
	readonly maximum: number;

	constructor(props: { readonly size: number; readonly maximum: number }) {
		super(`Frame has ${props.size} bytes; maximum is ${props.maximum}`);
		this.name = "FrameTooLargeError";
		this.size = props.size;
		this.maximum = props.maximum;
	}
}
