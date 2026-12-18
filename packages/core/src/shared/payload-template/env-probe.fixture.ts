// Stands in for `child.ts` in the tests: reports what the child process sees.
process.stdout.write(
  JSON.stringify({ env: process.env, cwd: process.cwd() }),
  () => process.exit(0)
);
