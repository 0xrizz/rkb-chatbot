import * as fs from "node:fs";
import * as path from "node:path";
import { plugin } from "bun";

const sddArtifactsLibDir = fs.existsSync(path.resolve(import.meta.dir, "../../sdd/lib"))
  ? path.resolve(import.meta.dir, "../../sdd/lib")
  : path.resolve(import.meta.dir, "../../../sdd/artifacts/lib");

plugin({
  name: "sdd-lib-staging-resolver",
  setup(build) {
    build.onResolve({ filter: /^\.\.\/sdd\/lib\// }, (args) => {
      const rel = args.path.replace(/^\.\.\/sdd\/lib\//, "");
      const candidate = path.join(sddArtifactsLibDir, rel);
      if (fs.existsSync(candidate)) {
        return { path: candidate };
      }
      return undefined;
    });
  },
});
