export function quotedSubjects(text: string): string[] {
	return Array.from(text.matchAll(/"([^"]+)"/g)).map(([, subject]) => subject);
}
