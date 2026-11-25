// Prints the lean OpenCode config (incl. vel-brain) for `OPENCODE_CONFIG_CONTENT=$(npx vite-node scripts/live/cli-opencode-config.ts) opencode run --agent vel-brain ...`
const { leanConfig } = await import("../../packages/server/src/agents.js");
process.stdout.write(leanConfig("opencode", process.cwd())!.OPENCODE_CONFIG_CONTENT!);
