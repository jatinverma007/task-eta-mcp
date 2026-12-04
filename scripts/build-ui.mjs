// Bundles each browser view into one self-contained HTML file in dist/.
// Hosts render the in-chat view in a sandboxed frame, so nothing may load from elsewhere.
import { build } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";

mkdirSync("dist", { recursive: true });
const views = [
  { entry: "ui/widget.ts", out: "dist/widget.html", title: "Task progress" },
  { entry: "ui/dashboard.ts", out: "dist/dashboard.html", title: "Task ETA" },
];
for (const v of views) {
  const result = await build({ entryPoints: [v.entry], bundle: true, format: "iife", minify: true, write: false, target: "es2020", legalComments: "none" });
  const js = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${v.title}</title></head><body><script>${js}</script></body></html>`;
  writeFileSync(v.out, html);
  console.log(`${v.out}  ${(html.length / 1024).toFixed(0)} KB`);
}
