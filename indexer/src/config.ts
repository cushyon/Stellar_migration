import "dotenv/config";
import { ConfigError, loadConfig, type Config } from "./configFromEnv.js";

// A wrong setting stops the process here, with the list of problems and no stack trace.
function loadOrExit(): Config {
  try {
    return loadConfig(process.env);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}

export const config = loadOrExit();

export type { Config };
