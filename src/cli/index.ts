#!/usr/bin/env node
import yargs, { Options } from "yargs";
import { hideBin } from "yargs/helpers";
import { runGenerate, runWatch } from "../core";
import { checkAndNotify } from "./notifier";

const sharedOptions = {
  config: {
    alias: "c",
    type: "string",
    describe: "Path to config file",
    demandOption: true,
    default: "./hono-docs.ts",
  },
  "no-cache": {
    type: "boolean",
    describe: "Bypass the incremental cache and force a full regeneration",
    default: false,
  },
} as const satisfies Record<string, Options>;

yargs(hideBin(process.argv))
  .scriptName("hono-docs")
  .command(
    "generate",
    "Generate OpenAPI JSON",
    (y) =>
      y.options(sharedOptions).option("watch", {
        alias: "w",
        type: "boolean",
        describe: "Watch for file changes and seamlessly rebuild",
        default: false,
      }),
    async (argv) => {
      try {
        const noCache = argv.cache === false || argv["no-cache"] === true;
        if (argv.watch) {
          await runWatch(argv.config, { noCache });
        } else {
          await runGenerate(argv.config, { noCache });
          await checkAndNotify();
        }
      } catch (e) {
        console.error("❌", e);
        process.exit(1);
      }
    },
  )
  .command(
    "validate",
    "Validate that the generated OpenAPI spec matches the source code without writing to disk",
    (y) => y.options(sharedOptions),
    async (argv) => {
      try {
        const noCache = argv.cache === false || argv["no-cache"] === true;
        await runGenerate(argv.config, { noCache, validate: true });
        await checkAndNotify();
      } catch (e) {
        console.error("❌", (e as Error).message);
        process.exit(1);
      }
    },
  )
  .epilog(
    "More from rcmade: Ray Secrets — manage .env & CI secrets across dev, staging, and prod (https://secrets.rcmade.io/?utm_source=hono-docs&utm_medium=cli-help)",
  )
  .demandCommand(1)
  .help()
  .parse();
