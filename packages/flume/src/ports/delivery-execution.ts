export interface DeliveryExecution {
	readonly signal: AbortSignal;
	assertCanInvoke(): void;
	assertCanSettle(): void;
}
