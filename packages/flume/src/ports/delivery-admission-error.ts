export class DeliveryAdmissionError extends Error {
	constructor(
		readonly reason:
			"capacity" | "policy" | "closed" | "lease" | "deadline" | "pending",
	) {
		super(`delivery admission: ${reason}`);
		this.name = "DeliveryAdmissionError";
	}
}
