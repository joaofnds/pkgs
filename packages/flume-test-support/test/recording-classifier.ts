type Classification = "refused" | "rejected" | "unknown";

export class RecordingClassifier {
	readonly classified: unknown[] = [];

	constructor(private readonly answer: () => Classification) {}

	readonly classify = (error: unknown): Classification => {
		this.classified.push(error);
		return this.answer();
	};
}
