// Landing-page choreography: the headline, the benchmark race, the counted proof figures, the demo video.
(() => {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Headline words come into focus one after another, then the seal-dot stamps the period.
  const title = document.querySelector(".hero-title");
  if (title) {
    title.querySelectorAll(".word").forEach((word, i) => word.style.setProperty("--w", i));
    requestAnimationFrame(() => title.classList.add("is-in"));
  }

  const inView = (el, threshold, run) => {
    if (!("IntersectionObserver" in window)) return run();
    const io = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      io.disconnect();
      run();
    }, { threshold });
    io.observe(el);
  };

  // Race: both lanes replay one real benchmark run each. Marks are real tool calls,
  // and both clocks run at the same sped-up rate, so the gap is the measured gap.
  const race = document.querySelector("[data-race]");
  if (race && !reduceMotion) {
    const RACE_MS = 6500;
    const lanes = [...race.querySelectorAll("[data-seconds]")].map((lane) => ({
      lane,
      seconds: Number(lane.dataset.seconds),
      time: lane.querySelector(".lane-time"),
      final: lane.querySelector(".lane-time").textContent,
      marks: [...lane.querySelectorAll(".lane-steps i")],
    }));
    const longest = Math.max(...lanes.map((lane) => lane.seconds));
    let frame = 0;
    const play = () => {
      cancelAnimationFrame(frame);
      race.classList.add("is-armed");
      lanes.forEach(({ lane, marks }) => {
        lane.classList.remove("is-done");
        marks.forEach((mark) => mark.classList.remove("is-on"));
      });
      const start = performance.now();
      const tick = (now) => {
        const clock = ((now - start) / RACE_MS) * longest;
        lanes.forEach(({ lane, seconds, time, final, marks }) => {
          const done = clock >= seconds;
          const shown = Math.floor((Math.min(clock, seconds) / seconds) * marks.length);
          marks.forEach((mark, i) => mark.classList.toggle("is-on", i < shown || done));
          time.textContent = done ? final : `${Math.floor(Math.max(0, clock))} s`;
          lane.classList.toggle("is-done", done);
        });
        if (clock < longest) frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    };
    const replay = race.querySelector("[data-race-replay]");
    replay.hidden = false;
    replay.addEventListener("click", play);
    race.classList.add("is-armed");
    inView(race, 0.35, play);
  }

  // Proof figures count up once, when first seen.
  if (!reduceMotion) {
    document.querySelectorAll("[data-count]").forEach((el) => {
      const [, before, number, after] = el.textContent.match(/^(\D*)([\d.]+)(.*)$/) ?? [];
      if (number === undefined) return;
      const target = Number(number);
      const digits = (number.split(".")[1] ?? "").length;
      const final = el.textContent;
      inView(el, 0.6, () => {
        const start = performance.now();
        const tick = (now) => {
          const t = Math.min(1, (now - start) / 900);
          el.textContent = t < 1 ? `${before}${(target * (1 - (1 - t) ** 4)).toFixed(digits)}${after}` : final;
          if (t < 1) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    });
  }

  // Demo video: plays muted while on screen, never autoplays under reduced motion.
  const video = document.getElementById("demo-video");
  if (video) {
    if (!reduceMotion && "IntersectionObserver" in window) {
      new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) video.play().catch(() => {});
        else video.pause();
      }, { threshold: 0.5 }).observe(video);
    }
    document.querySelectorAll("[data-play-demo]").forEach((link) => {
      link.addEventListener("click", () => video.play().catch(() => {}));
    });
  }
})();
