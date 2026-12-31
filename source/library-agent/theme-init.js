(() => {
  try {
    if (localStorage.getItem("zagent_theme_v1") === "dark") {
      document.documentElement.dataset.theme = "dark";
    }
  } catch (e) {
    // Ignore storage access restrictions
  }
})();
