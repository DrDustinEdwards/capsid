import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";

const SRC_DIR = join(import.meta.dirname, "..", "src");

export interface SourceFile {
  name: string;
  text: string;
}

// Fails loudly on an empty walk instead of letting every scanner pass vacuously.
const MIN_SOURCE_FILES = 10;

function collectSourceFiles(root: string): SourceFile[] {
  const out: SourceFile[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) {
        out.push({
          name: full
            .slice(root.length + 1)
            .split(sep)
            .join("/"),
          text: readFileSync(full, "utf8"),
        });
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function sourceFiles(): SourceFile[] {
  const files = collectSourceFiles(SRC_DIR);
  if (files.length < MIN_SOURCE_FILES) {
    throw new Error(
      `the src/ walk found ${files.length} files, fewer than the ${MIN_SOURCE_FILES} floor. ` +
        `Either the directory moved or the walk is broken; every source guard that reads through here is now scanning nothing.`,
    );
  }
  return files;
}

export function sourceFile(name: string): string {
  const found = sourceFiles().find((f) => f.name === name);
  if (!found) throw new Error(`src/${name} not found by the source walk`);
  return found.text;
}
