const assert = require("assert");
const { add, sub, multiply } = require("./calc.js");
let failed = 0;
function check(name, fn) {
  try { fn(); } catch (e) { failed += 1; console.log("FAIL: " + name + " -> " + e.message); }
}
check("add", () => assert.strictEqual(add(2, 3), 5));
check("sub", () => assert.strictEqual(sub(5, 2), 3));
check("multiply", () => assert.strictEqual(multiply(2, 3), 6));
if (failed > 0) {
  console.log(failed + " failing");
  process.exit(1);
}
console.log("All tests pass");
