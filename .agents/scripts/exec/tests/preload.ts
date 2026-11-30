import * as fs from "node:fs";
import * as path from "node:path";
import { plugin } from "bun";

const sddLibDir = fs.existsSync(path.resolve(import.meta.dir, "../../sdd/lib"))
  ? path.resolve(import.meta.dir, "../../sdd/lib")
  : path.resolve(import.meta.dir, "../../../sdd/artifacts/lib");

plugin({
  name: "sdd-lib-staging-redirect",
  setup(build) {
    build.onResolve({ filter: /^\.\.\/sdd\/lib\/.+\.ts$/ }, (args) => {
      const file = args.path.slice("../sdd/lib/".length);
      return { path: path.join(sddLibDir, file) };
    });
  },
});
