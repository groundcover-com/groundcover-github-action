import * as path from "node:path";
import commonjs from "@rollup/plugin-commonjs";
import json from "@rollup/plugin-json";
import nodeResolve from "@rollup/plugin-node-resolve";
import typescript from "@rollup/plugin-typescript";
import license from "rollup-plugin-license";

const config = {
  input: "src/index.ts",
  output: {
    file: "dist/index.js",
    format: "es",
    sourcemap: true,
  },
  plugins: [
    typescript(),
    // OTel 3.x picks its platform code via package "imports" (#platform): without
    // "node" rollup bundles the browser exporters. Its ESM gRPC exporter loads
    // @grpc/grpc-js through createRequire, which rollup leaves as a runtime require
    // that fails on a runner with no node_modules; "require" takes the CJS build.
    nodeResolve({ preferBuiltins: true, exportConditions: ["node", "require"] }),
    commonjs({
      transformMixedEsModules: true,
    }),
    json(),
    license({
      thirdParty: {
        output: path.join("dist", "licenses.txt"),
      },
    }),
  ],
};

export default config;
