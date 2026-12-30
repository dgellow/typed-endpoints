import { pascalCase } from "./plan.ts";

export function pathToTypeName(path: string): string {
  const cleaned = path
    .replace(/^\/api\/(internal\/)?/, "")
    .replace(
      /\[(?:\.\.\.)?([^\]]+)\]/g,
      (_, p) => `By${p.charAt(0).toUpperCase()}${p.slice(1)}`,
    );
  return pascalCase(cleaned);
}
