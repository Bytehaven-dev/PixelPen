import { relative } from "node:path";

// Under --unhandled-rejections=strict, observe the origin before node:test
// handles the exception. Keep the stack in the runner's normal failure log.
// A monitor does not intercept exceptions or make rejected promises handled.
process.on("uncaughtExceptionMonitor", (_error, origin) => {
  if (origin !== "unhandledRejection") return;
  const file = process.argv[1] ? relative(process.cwd(), process.argv[1]) : "node";
  console.error("[unhandledRejection]", file);
  process.exitCode = 1;
});
