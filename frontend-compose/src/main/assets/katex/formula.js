"use strict";

const formula = document.getElementById("formula");
const output = document.getElementById("output");
katex.render(formula.textContent, output, {
  displayMode: formula.hasAttribute("data-display"),
  throwOnError: false,
  trust: false,
  strict: "ignore",
  maxExpand: 1000,
  maxSize: 20,
  output: "htmlAndMathml",
});

document.fonts.ready.then(() => {
  const { width, height } = output.getBoundingClientRect();
  document.title = `katex:${Math.ceil(width)}:${Math.ceil(height)}`;
});
