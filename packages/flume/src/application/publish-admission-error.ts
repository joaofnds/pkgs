export class PublishAdmissionError extends Error {
	constructor() {
		super("Core publish admission is full");
		this.name = "PublishAdmissionError";
	}
}
