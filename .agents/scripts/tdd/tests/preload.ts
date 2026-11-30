import { existsSync } from "node:fs";
import path from "node:path";

const SDD_LIB_DIR = existsSync(path.resolve(import.meta.dir, "../../sdd/lib"))
  ? path.resolve(import.meta.dir, "../../sdd/lib")
  : path.resolve(import.meta.dir, "../../../sdd/artifacts/lib");
const STAGING_TS_ENTRY = path.resolve(
  import.meta.dir,
  "../../../../../../../../tools/zerog-cli/node_modules/typescript/lib/typescript.js",
);

const globalKey = "__tdd_staging_preload_registered__";
const g = globalThis as Record<string, unknown>;

if (!g[globalKey]) {
  g[globalKey] = true;

  Bun.plugin({
    name: "tdd-staging-sdd-lib-redirect",
    setup(build) {
      build.onResolve({ filter: /^(?:\.\.\/)+sdd\/lib\/.+$/ }, (args) => {
        const match = args.path.match(/sdd\/lib\/(.+)$/);
        if (!match) return undefined;
        return { path: path.join(SDD_LIB_DIR, match[1]!) };
      });

      build.onResolve({ filter: /^typescript$/ }, () => {
        const localTs = path.resolve(
          import.meta.dir,
          "../../../../node_modules/typescript/lib/typescript.js",
        );
        if (existsSync(localTs)) {
          return { path: localTs };
        }
        if (existsSync(STAGING_TS_ENTRY)) {
          return { path: STAGING_TS_ENTRY };
        }
        return undefined;
      });
    },
  });
}
