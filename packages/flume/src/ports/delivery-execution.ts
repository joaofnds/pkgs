export interface DeliveryExecution {
	readonly signal: AbortSignal;
	now(): number;
	assertCanInvoke(): void;
	assertCanSettle(): void;
}
