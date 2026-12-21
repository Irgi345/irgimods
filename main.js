/* =========================================================
   Irgi Ossa Maratino — Personal Profile
   main.js
   ========================================================= */

(function () {
  "use strict";

  /* -----------------------------------------------------
     Util
     ----------------------------------------------------- */
  const $ = (sel, ctx = document) => ctx.querySelector(sel);
  const $$ = (sel, ctx = document) => Array.from(ctx.querySelectorAll(sel));

  const prefersReducedMotion = () =>
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* -----------------------------------------------------
     Boot
     ----------------------------------------------------- */
  function boot() {
    // Hapus class no-js (fallback CSS aktif jika JS gagal dimuat)
    document.documentElement.classList.remove("no-js");

    // Animasi masuk setelah font & elemen siap
    onReady(() => {
      requestAnimationFrame(() => {
        document.body.classList.add("loaded");
      });
    });

    initScrollProgress();
    initNav();
    initReveal();

    if (!prefersReducedMotion()) {
      initCursor();
      initHeroParallax();
    }
  }

  /* -----------------------------------------------------
     onReady — tunggu DOM + font siap (dengan fallback)
     ----------------------------------------------------- */
  function onReady(callback) {
    let fired = false;
    const once = () => {
      if (fired) return;
      fired = true;
      callback();
    };

    if (document.readyState === "complete") {
      once();
      return;
    }

    window.addEventListener("load", once, { once: true });

    // Fallback kalau load tidak kunjung tiba (misal gambar lambat)
    setTimeout(once, 1200);
  }

  /* -----------------------------------------------------
     Scroll Progress Bar
     ----------------------------------------------------- */
  function initScrollProgress() {
    const bar = $(".scroll-progress");
    if (!bar) return;

    let rafId = null;

    const update = () => {
      const docEl = document.documentElement;
      const max = docEl.scrollHeight - window.innerHeight;
      const ratio = max > 0 ? window.scrollY / max : 0;
      bar.style.transform = "scaleX(" + Math.min(1, Math.max(0, ratio)) + ")";
      rafId = null;
    };

    window.addEventListener(
      "scroll",
      () => {
        if (rafId === null) {
          rafId = window.requestAnimationFrame(update);
        }
      },
      { passive: true }
    );

    update();
  }

  /* -----------------------------------------------------
     Navigasi — hide saat scroll ke bawah, show saat ke atas
     ----------------------------------------------------- */
  function initNav() {
    const nav = $("#nav");
    if (!nav) return;

    let lastY = window.scrollY;
    let ticking = false;

    const onScroll = () => {
      const y = window.scrollY;
      const goingDown = y > lastY;
      const pastThreshold = y > 140;

      if (goingDown && pastThreshold) {
        nav.classList.add("nav-hidden");
      } else {
        nav.classList.remove("nav-hidden");
      }

      lastY = y;
      ticking = false;
    };

    window.addEventListener(
      "scroll",
      () => {
        if (!ticking) {
          window.requestAnimationFrame(onScroll);
          ticking = true;
        }
      },
      { passive: true }
    );
  }

  /* -----------------------------------------------------
     Reveal on scroll (IntersectionObserver)
     ----------------------------------------------------- */
  function initReveal() {
    const els = $$(".reveal");
    if (els.length === 0) return;

    if (!("IntersectionObserver" in window)) {
      // Fallback: tampilkan semua
      els.forEach((el) => el.classList.add("in-view"));
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("in-view");
            observer.unobserve(entry.target);
          }
        });
      },
      {
        threshold: 0.12,
        rootMargin: "0px 0px -60px 0px",
      }
    );

    els.forEach((el) => observer.observe(el));
  }

  /* -----------------------------------------------------
     Custom Cursor (desktop / pointer fine)
     ----------------------------------------------------- */
  function initCursor() {
    // Skip di perangkat sentuh
    if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
      return;
    }

    const cursor = $(".cursor");
    const dot = $(".cursor-dot");
    if (!cursor || !dot) return;

    document.body.classList.add("cursor-enabled");

    let mouseX = window.innerWidth / 2;
    let mouseY = window.innerHeight / 2;
    let cursorX = mouseX;
    let cursorY = mouseY;
    let rafId = null;

    const onMove = (e) => {
      mouseX = e.clientX;
      mouseY = e.clientY;

      // Dot: langsung mengikuti
      dot.style.transform =
        "translate3d(" +
        mouseX +
        "px," +
        mouseY +
        "px,0) translate(-50%,-50%)";

      // Cursor: lerp (halus)
      if (rafId === null) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const tick = () => {
      // Lerp
      cursorX += (mouseX - cursorX) * 0.18;
      cursorY += (mouseY - cursorY) * 0.18;

      cursor.style.transform =
        "translate3d(" +
        cursorX +
        "px," +
        cursorY +
        "px,0) translate(-50%,-50%)";

      // Lanjut kalau belum settle (delta besar) — kalau tidak, hemat CPU
      const dx = Math.abs(mouseX - cursorX);
      const dy = Math.abs(mouseY - cursorY);

      if (dx > 0.1 || dy > 0.1) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = null;
      }
    };

    window.addEventListener("mousemove", onMove, { passive: true });

    // Hover state: elemen interaktif
    const hoverTargets = $$("a, button, .nav-links a, .interest-card");
    hoverTargets.forEach((el) => {
      el.addEventListener("mouseenter", () =>
        cursor.classList.add("cursor-hover")
      );
      el.addEventListener("mouseleave", () =>
        cursor.classList.remove("cursor-hover")
      );
    });

    // Sembunyikan saat kursor keluar window
    document.addEventListener("mouseleave", () => {
      cursor.style.opacity = "0";
      dot.style.opacity = "0";
    });

    document.addEventListener("mouseenter", () => {
      cursor.style.opacity = "";
      dot.style.opacity = "";
    });

    // Touch: sembunyikan custom cursor kalau ada sentuhan
    window.addEventListener(
      "touchstart",
      () => {
        cursor.style.opacity = "0";
        dot.style.opacity = "0";
      },
      { passive: true }
    );
  }

  /* -----------------------------------------------------
     Hero Parallax (mouse + scroll fade)
     ----------------------------------------------------- */
  function initHeroParallax() {
    if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
      return;
    }

    const hero = $(".hero");
    const heroBg = $(".hero-bg");
    if (!hero || !heroBg) return;

    let rafId = null;
    let targetX = 0;
    let targetY = 0;
    let currentX = 0;
    let currentY = 0;

    const onMove = (e) => {
      const cx = (e.clientX / window.innerWidth - 0.5) * 2;
      const cy = (e.clientY / window.innerHeight - 0.5) * 2;
      targetX = cx * -14;
      targetY = cy * -14;

      if (rafId === null) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const tick = () => {
      currentX += (targetX - currentX) * 0.08;
      currentY += (targetY - currentY) * 0.08;

      heroBg.style.transform =
        "translate3d(" +
        currentX.toFixed(2) +
        "px," +
        currentY.toFixed(2) +
        "px,0) scale(1.06)";

      const dx = Math.abs(targetX - currentX);
      const dy = Math.abs(targetY - currentY);

      if (dx > 0.15 || dy > 0.15) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = null;
      }
    };

    window.addEventListener("mousemove", onMove, { passive: true });

    // Scroll fade
    let scrollTicking = false;
    const onScroll = () => {
      const y = window.scrollY;
      const vh = window.innerHeight;

      if (y < vh) {
        const opacity = Math.max(0, 1 - y / (vh * 0.85));
        hero.style.opacity = opacity.toFixed(3);
      } else {
        hero.style.opacity = "0";
      }

      scrollTicking = false;
    };

    window.addEventListener(
      "scroll",
      () => {
        if (!scrollTicking) {
          window.requestAnimationFrame(onScroll);
          scrollTicking = true;
        }
      },
      { passive: true }
    );
  }

  /* -----------------------------------------------------
     Start
     ----------------------------------------------------- */
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();