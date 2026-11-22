import { patch } from "./patchlib.mjs";
patch("packages/harness/tests/real-world-regressions.test.ts", [
  [`    fs.writeFileSync(path.join(dir, "server.js"), "setInterval(()=>{},1000)");
    const started = await bashTool.execute({ command: "node server.js", run_in_background: true }, ctx());
    const id = /bash_\\w+/.exec(started.text)?.[0] as string;
    await shutdownBackgroundShells();
    let status = "";
    for (let i = 0; i < 40 && !status.includes("exited"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      status = (await bashOutputTool.execute({ shell_id: id }, ctx())).text;
    }
    expect(status).toContain("exited");`, `    const beat = path.join(dir, "beat.txt");
    fs.writeFileSync(path.join(dir, "server.js"), "let n=0;setInterval(()=>require('fs').writeFileSync('beat.txt',String(++n)),50)");
    await bashTool.execute({ command: "node server.js", run_in_background: true }, ctx());
    for (let i = 0; i < 100 && !fs.existsSync(beat); i++) await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(beat)).toBe(true);
    await shutdownBackgroundShells();
    await new Promise((r) => setTimeout(r, 300));
    const stopped = fs.readFileSync(beat, "utf-8");
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.readFileSync(beat, "utf-8")).toBe(stopped);`],
]);
patch("packages/server/tests/queue-and-folders.test.ts", [
  [`    await until(async () => JSON.stringify((await detail(fx, id)).messages).includes("answer to the queued one"), 15000);`, `    await until(async () => JSON.stringify((await detail(fx, id)).messages).includes("answer to the queued one"), 15000).catch(async (e) => {
      console.log("DEBUG", JSON.stringify(await detail(fx, id)).slice(0, 1500), fx.provider.requests.length);
      throw e;
    });`],
]);
