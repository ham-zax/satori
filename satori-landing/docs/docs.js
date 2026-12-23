// Docs page: contents menu state, current-section marker, and copy buttons on command blocks.
(() => {
  const details = document.querySelector(".docs-toc details");
  if (details) {
    const wide = window.matchMedia("(min-width: 1101px)");
    // A sidebar on wide screens, a closed menu on narrow ones.
    const sync = () => { details.open = wide.matches; };
    sync();
    wide.addEventListener("change", sync);

    const links = new Map(
      [...details.querySelectorAll('a[href^="#"]')].map((link) => [link.hash.slice(1), link]),
    );
    const sections = [...links.keys()].map((id) => document.getElementById(id)).filter(Boolean);
    let current;
    const mark = () => {
      const line = window.innerHeight * 0.3;
      const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      const active = atEnd
        ? sections.at(-1)
        : sections.filter((section) => section.getBoundingClientRect().top <= line).at(-1);
      if (active === current) return;
      if (current) links.get(current.id).removeAttribute("aria-current");
      if (active) links.get(active.id).setAttribute("aria-current", "true");
      current = active;
    };
    let queued = false;
    window.addEventListener("scroll", () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; mark(); });
    }, { passive: true });
    mark();

    details.addEventListener("click", (event) => {
      if (!wide.matches && event.target.closest("a")) details.open = false;
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || wide.matches || !details.open) return;
      details.open = false;
      details.querySelector("summary").focus();
    });
  }

  document.querySelectorAll("main pre").forEach((pre) => {
    const wrap = document.createElement("div");
    wrap.className = "docs-code";
    pre.replaceWith(wrap);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy-btn";
    button.textContent = "Copy";
    button.setAttribute("aria-label", "Copy code");
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(pre.textContent.trim());
        button.textContent = "Copied";
        button.classList.add("copied");
      } catch {
        button.textContent = "Copy failed";
      }
      setTimeout(() => {
        button.textContent = "Copy";
        button.classList.remove("copied");
      }, 1400);
    });
    wrap.append(pre, button);
  });
})();
