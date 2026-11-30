import * as fs from "node:fs";
import { resolve } from "node:path";
import { plugin } from "bun";

const sddLibDir = fs.existsSync(resolve(import.meta.dir, "../../sdd/lib"))
  ? resolve(import.meta.dir, "../../sdd/lib")
  : resolve(import.meta.dir, "../../../sdd/artifacts/lib");

plugin({
  name: "sandbox-sdd-lib-redirect",
  setup(build) {
    build.onResolve({ filter: /^\.\.\/sdd\/lib\/(.+)$/ }, (args) => {
      const subpath = args.path.replace(/^\.\.\/sdd\/lib\//, "");
      return { path: resolve(sddLibDir, subpath) };
    });
  },
});
