/**
 * `bun run browser <command>`: agent-browser with this checkout's
 * `agent-browser.json` when it has one. agent-browser takes a browser to run
 * only from a config file it is given by name, never from one it finds.
 */
const config = `${import.meta.dir}/../agent-browser.json`;
const own = (await Bun.file(config).exists()) ? ["--config", config] : [];
const run = Bun.spawn(["agent-browser", ...own, ...Bun.argv.slice(2)], {
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(await run.exited);
