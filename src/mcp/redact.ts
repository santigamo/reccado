const SECRET_KEY = /secret|token|plaintext/i;

/** Drop anything that looks like a secret before the agent sees it. */
export function stripSecrets(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripSecrets);
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value)
				.filter(([k]) => !SECRET_KEY.test(k))
				.map(([k, v]) => [k, stripSecrets(v)]),
		);
	return value;
}
