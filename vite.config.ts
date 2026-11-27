import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  oxc: { jsx: { runtime: "classic" } },
  build: {
    outDir: ".",
    emptyOutDir: false,
    copyPublicDir: false,
    lib: {
      entry: "src/index.tsx",
      formats: ["es"],
      fileName: () => "plugin.js",
    },
    rolldownOptions: {
      output: {
        codeSplitting: false,
      },
    },
    minify: false,
  },
  plugins: [
    {
      name: "plugin-contract",
      enforce: "pre",
      apply: "build",
      resolveId(id) {
        if (
          /^react(?:-dom)?(?:\/|$)/.test(id) ||
          id === "@buzz/author" ||
          id === "@deepseek-ai/cordis" ||
          id.startsWith("@deepseek-ai/cordis/")
        ) {
          throw new Error(
            "Buzz supplies React and the plugin API at runtime; import them as types only",
          );
        }
      },
      generateBundle(_options, bundle) {
        const outputs = Object.values(bundle);
        const mod = outputs[0];
        if (
          outputs.length !== 1 ||
          mod?.type !== "chunk" ||
          mod.imports.length ||
          mod.dynamicImports.length
        ) {
          throw new Error(
            "A Buzz plugin must emit one self-contained plugin.js module with zero imports",
          );
        }
        if (!mod.exports.includes("apply")) {
          throw new Error("plugin.js must export apply(ctx)");
        }
        if (!mod.exports.includes("inject")) {
          throw new Error("plugin.js must export inject");
        }
      },
    },
  ],
});
