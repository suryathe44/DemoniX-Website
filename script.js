"use strict";

const toggle = document.getElementById("menu-toggle");
const nav = document.getElementById("mobile-nav");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function closeMenu() {
  nav.hidden = true;
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-label", "Open menu");
}

toggle.addEventListener("click", () => {
  nav.hidden = !nav.hidden;
  toggle.setAttribute("aria-expanded", String(!nav.hidden));
  toggle.setAttribute("aria-label", nav.hidden ? "Open menu" : "Close menu");
});

nav.addEventListener("click", (e) => {
  if (e.target.closest("a")) closeMenu();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !nav.hidden) {
    closeMenu();
    toggle.focus();
  }
});

// IntersectionObserver for shield scene & scroll-reveal elements
const revealEls = document.querySelectorAll(".reveal");
if (reducedMotion || !("IntersectionObserver" in window)) {
  revealEls.forEach((el) => el.classList.add("is-visible"));
} else {
  const shieldObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        entry.target.classList.toggle("in-view", entry.isIntersecting);
      }
    },
    { threshold: 0 }
  );
  document.querySelectorAll(".shield-scene").forEach((el) => shieldObserver.observe(el));

  const revealObserver = new IntersectionObserver(
    (entries, observer) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.12, rootMargin: "0px 0px -40px 0px" }
  );
  revealEls.forEach((el) => revealObserver.observe(el));
}

// Scroll-reactive atmospheric canvas (#050205 + magenta/vermilion/cobalt rim glows)
const canvas = document.getElementById("ambient-canvas");
if (canvas && canvas.getContext) {
  const ctx = canvas.getContext("2d");
  const shieldImg = document.querySelector(".shield-scene img");
  let width = 0;
  let height = 0;
  let scrollProgress = 0;
  let targetScroll = 0;
  let tick = 0;

  const particles = Array.from({ length: 34 }, (_, i) => ({
    x: (i * 0.61803398875) % 1,
    y: ((i * 0.38196601125) + 0.1) % 1,
    r: 0.8 + (i % 3) * 0.6,
    speed: 0.00012 + (i % 5) * 0.00004,
    hue: i % 3 === 0 ? "75, 139, 255" : i % 3 === 1 ? "255, 91, 30" : "255, 255, 255"
  }));

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function updateScroll() {
    const maxScroll = Math.max(document.documentElement.scrollHeight - window.innerHeight, 1);
    targetScroll = Math.min(Math.max(window.scrollY / maxScroll, 0), 1);
    if (shieldImg && !reducedMotion) {
      const scale = 1 + Math.min(window.scrollY / 900, 1) * 0.08;
      shieldImg.style.setProperty("--scroll-scale", scale.toFixed(3));
    }
  }

  function drawFrame() {
    scrollProgress += (targetScroll - scrollProgress) * 0.08;
    tick += 0.006;

    ctx.fillStyle = "#050205";
    ctx.fillRect(0, 0, width, height);

    // Left magenta / crimson rim glow
    const leftY = height * (0.35 + scrollProgress * 0.25);
    const leftGrad = ctx.createRadialGradient(width * 0.08, leftY, 0, width * 0.08, leftY, Math.max(width, height) * 0.55);
    leftGrad.addColorStop(0, "rgba(195, 24, 92, 0.22)");
    leftGrad.addColorStop(0.5, "rgba(120, 14, 72, 0.08)");
    leftGrad.addColorStop(1, "rgba(5, 2, 5, 0)");
    ctx.fillStyle = leftGrad;
    ctx.fillRect(0, 0, width, height);

    // Right warm vermilion-orange studio glow
    const rightY = height * (0.28 + (1 - scrollProgress) * 0.35);
    const rightGrad = ctx.createRadialGradient(width * 0.88, rightY, 0, width * 0.88, rightY, Math.max(width, height) * 0.58);
    rightGrad.addColorStop(0, "rgba(255, 91, 30, 0.20)");
    rightGrad.addColorStop(0.45, "rgba(255, 110, 53, 0.07)");
    rightGrad.addColorStop(1, "rgba(5, 2, 5, 0)");
    ctx.fillStyle = rightGrad;
    ctx.fillRect(0, 0, width, height);

    // Subtle cobalt telemetry glow in center-lower depth
    const cobaltX = width * (0.5 + Math.sin(tick) * 0.06);
    const cobaltY = height * (0.68 - scrollProgress * 0.22);
    const cobaltGrad = ctx.createRadialGradient(cobaltX, cobaltY, 0, cobaltX, cobaltY, Math.max(width, height) * 0.42);
    cobaltGrad.addColorStop(0, "rgba(36, 107, 255, 0.14)");
    cobaltGrad.addColorStop(1, "rgba(5, 2, 5, 0)");
    ctx.fillStyle = cobaltGrad;
    ctx.fillRect(0, 0, width, height);

    // Subtle drifting telemetry particles
    for (const p of particles) {
      const py = ((p.y - scrollProgress * 0.35 - tick * p.speed * 18) % 1 + 1) % 1;
      const px = (p.x + Math.sin(tick * 0.8 + p.y * 6) * 0.01) * width;
      ctx.beginPath();
      ctx.arc(px, py * height, p.r, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${p.hue}, 0.28)`;
      ctx.fill();
    }

    if (!reducedMotion) {
      requestAnimationFrame(drawFrame);
    }
  }

  resize();
  updateScroll();
  window.addEventListener("resize", resize);
  window.addEventListener("scroll", updateScroll, { passive: true });

  if (reducedMotion) {
    drawFrame();
  } else {
    requestAnimationFrame(drawFrame);
  }
}

function feedbackUrl(category, clarity, note) {
  const url = new URL("https://github.com/suryathe44/AI_Shield/issues/new");
  url.searchParams.set("title", `[Feedback] ${category}`);
  url.searchParams.set(
    "body",
    [
      "## DemoniX & AI Shield Feedback",
      `Category: ${category}`,
      `Guidance clear: ${clarity}`,
      "",
      "## Details",
      note.trim().slice(0, 500) || "No additional note provided.",
      "",
      "---",
      "Submitted via DemoniX Website. Please verify no sensitive credentials or personal financial data are present."
    ].join("\n")
  );
  return url.toString();
}
const form=document.getElementById("feedback-form");
const review = document.getElementById("feedback-review");
const reviewCancel = document.getElementById("review-cancel");

if (form && review) {
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!form.reportValidity()) return;
    const data = new FormData(form);
    const category = String(data.get("type") || "");
    const note = String(data.get("note") || "").trim().slice(0, 500);
    document.getElementById("review-category").textContent = category;
    document.getElementById("review-note").textContent = note;
    document.getElementById("review-link").href = feedbackUrl(category, String(data.get("clarity") || ""), note);
    review.hidden = false;
    document.getElementById("review-link").focus();
  });

  if (reviewCancel) {
    reviewCancel.addEventListener("click", () => {
      review.hidden = true;
      form.querySelector('[type="submit"]').focus();
    });
  }
}
