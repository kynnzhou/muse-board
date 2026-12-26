import { build } from "esbuild";
import { writeFileSync } from "node:fs";
const { outputFiles } = await build({
  entryPoints: ["tests/preview.tsx"],
  bundle: true,
  jsx: "automatic",
  write: false,
  minify: true,
  outfile: "board.js",
  loader: {
    ".svg": "dataurl",
    ".webp": "dataurl",
    ".png": "dataurl",
    ".woff2": "dataurl",
  },
});
const code = (ext) => outputFiles.find((f) => f.path.endsWith(ext)).text;
writeFileSync(
  process.argv[2] || "../demo.html",
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Muse Board · 离线演示</title><style>' +
    code(".css") +
    '</style></head><body><div id="demo"></div><script>' +
    code(".js").replaceAll("</script", "<\/script") +
    "</script></body></html>",
);
