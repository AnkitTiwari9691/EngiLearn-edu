(() => {
    const footer = document.querySelector(".ridge-footer");
    const canvas = footer?.querySelector(".ridge-footer-canvas");
    if (!footer || !canvas) return;

    const year = document.getElementById("footerYear");
    if (year) year.textContent = String(new Date().getFullYear());

    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const tones = ["#d6e6f4", "#a8cae7", "#6b9ecc", "#34679a", "#1a3e66", "#0b2140"];
    const bayer = [[0,48,12,60,3,51,15,63],[32,16,44,28,35,19,47,31],[8,56,4,52,11,59,7,55],[40,24,36,20,43,27,39,23],[2,50,14,62,1,49,13,61],[34,18,46,30,33,17,45,29],[10,58,6,54,9,57,5,53],[42,26,38,22,41,25,37,21]];
    let width = 0, height = 0, frame = 0, lastDraw = 0;
    const resize = () => {
        const bounds = canvas.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        width = Math.max(1, Math.ceil(bounds.width / 3));
        height = Math.max(1, Math.ceil(bounds.height / 3));
        canvas.width = Math.round(bounds.width * dpr);
        canvas.height = Math.round(bounds.height * dpr);
        ctx.setTransform(dpr * bounds.width / width, 0, 0, dpr * bounds.height / height, 0, 0);
        draw(performance.now());
    };
    const draw = (time) => {
        if (!width || !height) return;
        if (!reducedMotion.matches && time - lastDraw < 70) { frame = requestAnimationFrame(draw); return; }
        lastDraw = time;
        const image = ctx.createImageData(width, height);
        const data = image.data;
        const t = reducedMotion.matches ? 0 : time * 0.00012;
        for (let x = 0; x < width; x++) {
            const nx = x / width;
            const wave = Math.sin(nx * 11 + t) * .025 + Math.sin(nx * 23 - t * .7) * .012 + Math.sin(nx * 5 + t * .35) * .025;
            const peaks = [0.16 + wave,0.28 + wave * .8,0.42 + wave * .65,0.56 + wave * .5,0.7 + wave * .32,0.83 + wave * .2];
            for (let y = 0; y < height; y++) {
                const ny = y / height;
                let band = -1;
                for (let i = peaks.length - 1; i >= 0; i--) if (ny >= peaks[i]) { band = i; break; }
                if (band < 0) continue;
                const color = tones[Math.min(band, tones.length - 1)];
                const k = parseInt(color.slice(1), 16);
                const threshold = (bayer[y & 7][x & 7] + .5) / 64;
                const coverage = Math.min(1, .32 + (ny - peaks[band]) * 9);
                if (threshold > coverage) continue;
                const p = (y * width + x) * 4;
                data[p] = k >> 16; data[p + 1] = (k >> 8) & 255; data[p + 2] = k & 255; data[p + 3] = 255;
            }
        }
        ctx.putImageData(image, 0, 0);
        if (!reducedMotion.matches) frame = requestAnimationFrame(draw);
    };
    const observer = new IntersectionObserver((entries) => {
        if (entries[0].isIntersecting) { if (!frame) frame = requestAnimationFrame(draw); }
        else { cancelAnimationFrame(frame); frame = 0; }
    }, { rootMargin: "100px" });
    observer.observe(footer);
    new ResizeObserver(resize).observe(canvas);
    reducedMotion.addEventListener?.("change", resize);
})();
