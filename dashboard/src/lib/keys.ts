export const PUSH_KEY = ["push"];

// The one document the Registrations page reads. It is private: the numbers live there, never here.
export const REGISTRATIONS = { ns: "capsid", path: "registrations.md" };

export function parseDocParam(value: string | null): { ns: string; path: string } | null {
  if (!value) return null;
  const i = value.indexOf("/");
  if (i <= 0 || i === value.length - 1) return null;
  return { ns: value.slice(0, i), path: value.slice(i + 1) };
}
