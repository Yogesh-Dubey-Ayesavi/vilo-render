let ctx, t0;
onmessage = (e) => { ctx = e.data.canvas.getContext("2d"); t0 = performance.now(); requestAnimationFrame(step); };
function step(now) {
  const t = (now - t0) / 1000;
  ctx.clearRect(0, 0, 640, 200); ctx.fillStyle = "#e63b2e"; ctx.fillRect(t * 500, 60, 80, 80);
  requestAnimationFrame(step);
}
