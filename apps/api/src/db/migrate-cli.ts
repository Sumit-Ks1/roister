import { loadEnv } from "../config.js";
import { migrate } from "./migrate.js";
import { needsSsl } from "./pool.js";

const env = loadEnv();
const url = env.DATABASE_URL_UNPOOLED || env.DATABASE_URL;
migrate(url, needsSsl(url, env.DB_SSL), console.log)
  .then((v) => {
    console.log(`migrations up to date (${v})`);
  })
  .catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
