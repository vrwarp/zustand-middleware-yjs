import { defineConfig, } from "rollup";
import commonjs from "@rollup/plugin-commonjs";
import resolve from "@rollup/plugin-node-resolve";
import typescript from "@rollup/plugin-typescript";

/**
 * The declarations of the internal modules are unreachable through `exports`,
 * so only the entry's is published. It is emitted twice because TypeScript
 * decides a declaration's module format from its extension: ESM consumers
 * (`moduleResolution: "nodenext"`) need `.d.mts`, or the default import is
 * typed as the CommonJS namespace. A relative import in the entry declaration
 * would dangle in both copies, so it fails the build instead of shipping.
 *
 * @type {() => import("rollup").Plugin}
 */
const publishEntryDeclarations = () => {
  return {
    "name": "publish-entry-declarations",
    generateBundle (outputOptions, bundle) {
      const entry = Object.values(bundle)
        .find(({ fileName }) => fileName === "index.d.ts");

      if (entry?.type !== "asset") {
        throw new Error("dist/index.d.ts was not emitted");
      }

      const source = String(entry.source);

      if (/\b(?:from |import |import\()["']\./u.test(source)) {
        throw new Error("index.d.ts must not reference other declaration files");
      }

      for (const fileName of Object.keys(bundle)) {
        if (fileName.endsWith(".d.ts") && fileName !== "index.d.ts") {
          // Rollup skips the bundle entries a plugin removes.
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete, no-restricted-syntax/noDeleteOperator
          delete bundle[fileName];
        }
      }

      this.emitFile({
        "type": "asset",
        "fileName": "index.d.mts",
        source,
      });
    },
  };
};

export default defineConfig({
  "input": "src/index.ts",
  "plugins": [
    resolve(),
    commonjs(),
    typescript({
      "tsconfig": "./tsconfig.json",
      "rootDir": "src",
      "include": "**/*.(j|t)s",
      "exclude": [
        "node_modules",
        "dist",
        "examples",
        "test-react",
        "**/*.(config|test|spec).(j|t)sx?"
      ],
    }),
    publishEntryDeclarations(),
  ],
  "output": [
    {
      "name": "ESM",
      "file": "dist/yjs.mjs",
      "format": "es",
    },
    {
      "name": "CommonJs",
      "file": "dist/yjs.cjs",
      "format": "cjs",
      // `named` (was `default`): the middleware default export is now
      // accompanied by the public named exports `getYjsStoreHandle` and
      // `__scopedDiffDevSampling`. ESM consumers are unaffected; CJS consumers
      // reach the middleware via `require("...").default`.
      "exports": "named",
      // Sources only use `import * as yjs`, so the required module can be read
      // directly. The default interop wraps it in an object of getters, which
      // every `instanceof yjs.Map` on the hot paths then goes through.
      "interop": "esModule",
    }
  ],
  // Every peer dependency, subpaths included: a second inlined copy of yjs
  // breaks its `instanceof` checks.
  "external": [
    /^yjs(?:\/|$)/u,
    /^zustand(?:\/|$)/u,
  ],
});