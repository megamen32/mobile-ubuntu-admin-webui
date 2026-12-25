// Lets `node --test` run the TypeScript sources as they are: compiles them on
// the fly and resolves the "@/" alias and extensionless imports the way Next.js
// does. Needs Node 22.15+.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import ts from "typescript";

const src = path.resolve(import.meta.dirname, "../src");
const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 };

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/server") return next("next/server.js", context);
    let file = null;
    if (specifier.startsWith("@/")) file = path.join(src, specifier.slice(2));
    else if (specifier.startsWith(".") && context.parentURL?.startsWith(pathToFileURL(src).href)) {
      file = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
    }
    const found = file && [file, `${file}.ts`, `${file}/index.ts`].find((f) => /\.\w+$/.test(f) && existsSync(f));
    return found ? next(pathToFileURL(found).href, context) : next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return next(url, context);
    const source = readFileSync(fileURLToPath(url), "utf8");
    return { format: "module", source: ts.transpileModule(source, { compilerOptions }).outputText, shortCircuit: true };
  },
});
