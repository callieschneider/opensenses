window.opensenses.on("hud:state", ({ tone, label }) => {
  document.getElementById("pill").className = "pill " + (tone || "");
  document.getElementById("label").textContent = label || "";
});
