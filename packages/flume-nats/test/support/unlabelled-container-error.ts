export class UnlabelledContainerError extends Error {
	constructor() {
		super(
			"WORKSPACE_TEST_LABEL must label the container, so the run that started it can remove it",
		);
		this.name = "UnlabelledContainerError";
	}
}
