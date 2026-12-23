export function quotedSubjects(text: string): string[] {
	return [...text.matchAll(/"([^"]+)"/g)].map(([, subject]) => subject);
}
