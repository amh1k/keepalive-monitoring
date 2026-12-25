// Adds how old this copy of the page is. Without it the page shows the UTC time only.
const at = Date.parse(document.getElementById("updated").dateTime);
const ago = document.getElementById("ago");

function show() {
  const min = Math.floor((Date.now() - at) / 60000);
  const [n, unit] = min < 60 ? [min, "minute"] : min < 1440 ? [Math.floor(min / 60), "hour"] : [Math.floor(min / 1440), "day"];
  ago.textContent = min < 1 ? " (less than a minute ago)" : ` (${n} ${unit}${n === 1 ? "" : "s"} ago)`;
}

show();
setInterval(show, 60000);
document.addEventListener("visibilitychange", show);
