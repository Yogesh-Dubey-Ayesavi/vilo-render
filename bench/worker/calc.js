let n = 0;
setInterval(() => { n++; postMessage({ x: n * 15, n }); }, 33.3333);
