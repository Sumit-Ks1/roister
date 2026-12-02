import { defineConfig } from "tsup";

// Bundle the server with the workspace packages inlined; npm dependencies stay external (installed on Render).
export default defineConfig({
  entry: ["src/server.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  splitting: false,
  noExternal: [/^@roister\//],
});
