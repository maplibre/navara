import { globalIgnores } from "eslint/config";

import commonConfig from "../eslint.config.common.mjs";

/** @type { import("eslint").Linter.Config[] } */
export default [...commonConfig, globalIgnores(["wasm/**/*"])];
