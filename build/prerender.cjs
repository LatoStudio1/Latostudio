// Builds the published site into ./_site:
//  - copies the repo (without .git, .github, node_modules, _site)
//  - pre-compiles the page's JSX (no more in-browser Babel)
//  - renders the page to HTML ahead of time, so crawlers, AI tools and slow phones
//    get the full content immediately; React then takes over that HTML (hydration).
// If anything fails, the page is published unchanged (the site never breaks).
const fs = require("fs");
const path = require("path");

const ROOT = process.cwd();
const OUT = path.join(ROOT, "_site");
const SKIP = new Set([".git", ".github", "build", "node_modules", "_site"]);

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}

function build(html) {
  const ts = require("typescript");
  const React = require("react");
  const { renderToString } = require("react-dom/server");

  const open = '<script type="text/babel">';
  const start = html.lastIndexOf(open);
  if (start < 0) throw new Error("babel script not found");
  const end = html.indexOf("</script>", start);
  const jsx = html.slice(start + open.length, end);

  const compile = (src) => ts.transpileModule(src, {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2019 },
    reportDiagnostics: true,
  });
  // in the browser React reuses the pre-rendered page instead of rebuilding it;
  // small differences (e.g. phone vs desktop layout) are fixed silently by re-rendering
  const mountLine = /ReactDOM\.createRoot\([^;]*\)\.render\([^;]*\);\s*$/m;
  if (!mountLine.test(jsx)) throw new Error("mount line not found");
  const out = compile(jsx.replace(mountLine, 'ReactDOM.hydrateRoot(document.getElementById("root"), React.createElement(App), { onRecoverableError: function () {} });\n'));
  const errs = (out.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error && d.code < 5000);
  if (errs.length) throw new Error("JSX error: " + errs.map(d => ts.flattenDiagnosticMessageText(d.messageText, " ")).join("; "));
  const browserJs = out.outputText;

  // --- server render (desktop viewport, effects don't run) ---
  const ssrJs = compile(jsx.replace(mountLine, "return App;")).outputText;
  const noop = () => {};
  const mq = () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop });
  const fakeWindow = { innerWidth: 1440, innerHeight: 900, scrollY: 0, matchMedia: mq, addEventListener: noop, removeEventListener: noop, scrollTo: noop };
  const fakeDocument = { getElementById: () => null, querySelectorAll: () => [], body: { style: {}, scrollHeight: 0 }, addEventListener: noop };
  const fakeReactDOM = { createPortal: () => null, createRoot: () => ({ render: noop }) };
  const App = new Function("React", "ReactDOM", "window", "document", ssrJs)(React, fakeReactDOM, fakeWindow, fakeDocument);
  const markup = renderToString(React.createElement(App));
  const text = markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  if (text.length < 2000 || !text.includes("handle") || !text.includes("Lato Studio")) throw new Error("rendered page looks empty");

  let page = html.slice(0, start) +
    "<script>\n    window.addEventListener(\"DOMContentLoaded\", function () {\n" + browserJs + "\n    });\n  </script>" +
    html.slice(end + "</script>".length);
  page = page.replace(/\s*<script src="https:\/\/unpkg\.com\/@babel\/standalone[^>]*><\/script>/, "");
  if (!page.includes('<div id="root"></div>')) throw new Error("root div not found");
  page = page.replace('<div id="root"></div>', '<div id="root">' + markup + "</div>");
  return page;
}

// Replaces the Tailwind CDN (a ~400KB script that builds the styles in every visitor's
// browser) with one small pre-built CSS file. The config is read from index.html itself,
// so there is a single source of truth. If anything fails, the CDN stays and the site works.
function buildTailwind(file) {
  const os = require("os");
  const { execFileSync } = require("child_process");
  let html = fs.readFileSync(file, "utf8");
  const tag = /<script src="https:\/\/cdn\.tailwindcss\.com"><\/script>\s*<script>\s*([\s\S]*?)<\/script>/;
  const m = html.match(tag);
  if (!m) throw new Error("Tailwind CDN block not found");
  const config = new Function("var tailwind = {};\n" + m[1] + "\nreturn tailwind.config || {};")();
  config.content = [file];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tw-"));
  const cfgPath = path.join(tmp, "tailwind.config.cjs");
  const inPath = path.join(tmp, "in.css");
  fs.writeFileSync(cfgPath, "module.exports = " + JSON.stringify(config) + ";\n");
  fs.writeFileSync(inPath, "@tailwind base;\n@tailwind components;\n@tailwind utilities;\n");
  const cli = require.resolve("tailwindcss/lib/cli.js");
  fs.mkdirSync(path.join(OUT, "assets"), { recursive: true });
  const cssPath = path.join(OUT, "assets", "tw.css");
  execFileSync(process.execPath, [cli, "-c", cfgPath, "-i", inPath, "-o", cssPath, "--minify"], { stdio: "pipe" });
  const css = fs.readFileSync(cssPath, "utf8");
  if (css.length < 5000 || !css.includes(".max-w-7xl")) throw new Error("generated CSS looks incomplete");
  const v = require("crypto").createHash("sha1").update(css).digest("hex").slice(0, 8);
  html = html.replace(m[0], '<link rel="stylesheet" href="assets/tw.css?v=' + v + '" />');
  fs.writeFileSync(file, html);
  return css.length;
}

fs.rmSync(OUT, { recursive: true, force: true });
copyDir(ROOT, OUT);
const src = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
try {
  const page = build(src);
  fs.writeFileSync(path.join(OUT, "index.html"), page);
  console.log("Prerendered index.html (" + Math.round(page.length / 1024) + " KB)");
} catch (err) {
  console.log("::warning::Prerender skipped, publishing the page as is: " + err.message);
}
try {
  const size = buildTailwind(path.join(OUT, "index.html"));
  console.log("Built Tailwind CSS (" + Math.round(size / 1024) + " KB), CDN removed");
} catch (err) {
  console.log("::warning::Tailwind build skipped, keeping the CDN: " + err.message);
}
