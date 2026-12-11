export async function readApiJson<T>(response: Response): Promise<T> {
  const data = await response.json() as T & { error?: unknown };
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : `Request failed (${response.status})`;
    throw new Error(message);
  }
  return data;
}
