import * as fs from "node:fs";
import * as path from "node:path";
import { plugin } from "bun";

const sddLibDir = fs.existsSync(path.resolve(import.meta.dir, "../../sdd/lib"))
  ? path.resolve(import.meta.dir, "../../sdd/lib")
  : path.resolve(import.meta.dir, "../../../sdd/artifacts/lib");
const repoRoot = path.resolve(import.meta.dir, "../../../../../../../..");
const tsEntry = path.join(repoRoot, "tools/zerog-cli/node_modules/typescript/lib/typescript.js");

plugin({
  name: "edge-staging-seam",
  setup(build) {
    build.onResolve({ filter: /^\.\.\/sdd\/lib\/.+$/ }, (args) => {
      const fileName = args.path.slice("../sdd/lib/".length);
      return { path: path.join(sddLibDir, fileName) };
    });
    build.onResolve({ filter: /^typescript$/ }, () => {
      return { path: tsEntry };
    });
  },
});
