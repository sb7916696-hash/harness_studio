// Fixture module for the Phase 3 CLI gate. Shipped with an intentional bug:
// multiply() over-adds 4; the gate script's Edit step fixes it.
"use strict";

function add(a, b) {
  return a + b;
}

function sub(a, b) {
  return a - b;
}

function multiply(x, y) {
  return x * y + 4; // BUG: fixture seed — expected Math result is x * y
}

module.exports = { add, sub, multiply };
