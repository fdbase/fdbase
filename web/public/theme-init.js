(function () {
  try {
    var urlMode = null;
    try {
      var m = new URLSearchParams(window.location.search).get("mode");
      if (m === "dark" || m === "light") urlMode = m;
    } catch {
      // Ignore URL parsing errors.
    }
    var stored =
      urlMode ||
      window.localStorage.getItem("fdbase-color-mode") ||
      window.localStorage.getItem("tone-ui-color-mode");
    var mode =
      stored === "dark" || stored === "light"
        ? stored
        : window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light";
    var root = document.documentElement;
    if (mode === "dark") {
      root.classList.add("dark");
      root.setAttribute("data-theme", "dark");
      root.setAttribute("data-tone-mode", "dark");
      root.setAttribute("data-tn-mode", "dark");
      root.style.colorScheme = "dark";
    } else {
      root.classList.remove("dark");
      root.setAttribute("data-theme", "light");
      root.removeAttribute("data-tone-mode");
      root.removeAttribute("data-tn-mode");
      root.style.colorScheme = "light";
    }
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute("content", mode === "dark" ? "#0a0a0b" : "#ffffff");
    }
  } catch {
    // Ignore storage or matchMedia access errors.
  }
})();
