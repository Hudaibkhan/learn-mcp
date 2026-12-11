import { mkdir, readFile, writeFile } from "node:fs/promises";
import { build } from "vite";

const outputDirectory = "dist/widgets";
await mkdir(outputDirectory, { recursive: true });
const css = await readFile("widgets/widget.css", "utf8");

for (const [entry, title] of [
  ["orders", "Orders"],
  ["sales", "Sales summary"],
  ["order-form", "New order"],
]) {
  const result = await build({
    configFile: false,
    publicDir: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      minify: true,
      lib: { entry: "widgets/" + entry + ".tsx", formats: ["es"] },
    },
  });
  if (!Array.isArray(result) || result.length !== 1 || result[0].output.length !== 1) {
    throw new Error("Expected a single widget bundle for " + entry);
  }
  const chunk = result[0].output[0];
  if (chunk.type !== "chunk" || chunk.imports.length || chunk.dynamicImports.length) {
    throw new Error("Widget must be self-contained: " + entry);
  }
  const js = chunk.code.replace(/<\/(?=script)/gi, "<\\/");
  await writeFile(outputDirectory + "/" + entry + ".html", [
    '<!doctype html><html lang="en"><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>" + title + "</title><style>" + css + "</style>",
    '<body><div id="root"></div><script type="module">' + js + "</script></body></html>",
  ].join("\n"));
}
