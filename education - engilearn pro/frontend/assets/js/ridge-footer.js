(() => {
    const footer = document.querySelector(".ridge-footer");
    const canvas = footer?.querySelector(".ridge-footer-canvas");
    if (!footer || !canvas) return;

    const year = document.getElementById("footerYear");
    if (year) year.textContent = String(new Date().getFullYear());

    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const tones = ["#f2f6fa", "#d6e6f4", "#a8cae7", "#6b9ecc", "#34679a", "#1a3e66", "#0b2140"];
    const bayer = [[0,48,12,60,3,51,15,63],[32,16,44,28,35,19,47,31],[8,56,4,52,11,59,7,55],[40,24,36,20,43,27,39,23],[2,50,14,62,1,49,13,61],[34,18,46,30,33,17,45,29],[10,58,6,54,9,57,5,53],[42,26,38,22,41,25,37,21]];
    const hash = (x, y, seed) => { let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041); h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; return (h >>> 0) / 4294967296; };
    const noise = (x, y, seed) => { const xi=Math.floor(x), yi=Math.floor(y), xf=x-xi, yf=y-yi, u=xf*xf*(3-2*xf), v=yf*yf*(3-2*yf), a=hash(xi,yi,seed), b=hash(xi+1,yi,seed), c=hash(xi,yi+1,seed), d=hash(xi+1,yi+1,seed); return a+(b-a)*u+(c-a)*v+(a-b-c+d)*u*v; };
    const fbm = (x,y,seed) => { let sum=0, amp=.5, norm=0; for(let o=0;o<3;o++){sum+=noise(x,y,seed+o*31)*amp;norm+=amp;x*=2.03;y*=2.03;amp*=.5;} return sum/norm; };
    let width = 0, height = 0, frame = 0, lastDraw = 0;
    const resize = () => {
        const bounds = canvas.getBoundingClientRect();
        width = Math.max(1, Math.ceil(bounds.width / 2));
        height = Math.max(1, Math.ceil(bounds.height / 2));
        // putImageData writes raw bitmap pixels and ignores the canvas transform.
        // Match the backing bitmap to the dither grid, then let CSS scale it to
        // the full scene. A larger DPR bitmap clips the artwork to the left.
        canvas.width = width;
        canvas.height = height;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        draw(performance.now());
    };
    const draw = (time) => {
        if (!width || !height) return;
        if (!reducedMotion.matches && time - lastDraw < 70) { frame = requestAnimationFrame(draw); return; }
        lastDraw = time;
        const image = ctx.createImageData(width, height), data = image.data;
        const t = reducedMotion.matches ? 0 : time * 0.000025;
        const tops = Array.from({length:6}, (_, i) => {
            const k=i/5, base=height*(.31+.74*Math.pow(k,1.4)), amp=height*(.2+.24*k), freq=6-3.8*k;
            const tilt=(hash(i,7,37)-.5)*height*.34*(.4+k);
            return Float32Array.from({length:width},(_,x)=>{const u=x/width+t, r1=1-Math.abs(noise(u*freq+i*3.7,.5,37+i*101)*2-1), r2=1-Math.abs(noise(u*freq*2.3,3.5,38+i*101)*2-1), f=fbm(u*freq*4.1,9.5,39+i*101,3), h=r1*r1*.62+r2*.24+f*.14, e=Math.abs(x/width*2-1), flank=height*.5*k*k*k*(.55+.6*hash(i,11,37)); return Math.max(height*.12,base-h*amp+tilt*(u-.5)*2-flank*Math.pow(e,2.5));});
        });
        for(let y=0;y<height;y++) for(let x=0;x<width;x++){
            let layer=-1; for(let i=5;i>=0;i--) if(y>=tops[i][x]){layer=i;break;}
            const ny=y/height, fade=Math.max(0,Math.min(1,(ny-.04)/.34));
            let tone=layer<0?.015:((.12+.76*Math.pow(layer/5,1.6))*(1-Math.min(1,(y-tops[layer][x])/(height*(.08+.42*layer/5)))*(.88-.45*layer/5)));
            const fog=Math.max(0,1-ny*1.65)*.75; tone=tone*(1-fog)+.035*fog; tone*=fade;
            const v=Math.max(0,Math.min(1,tone*1.25+(bayer[y&7][x&7]/64-.5)*.18));
            const idx=Math.min(tones.length-1,Math.floor(v*(tones.length-1))), c=parseInt(tones[idx].slice(1),16), p=(y*width+x)*4;
            data[p]=c>>16;data[p+1]=(c>>8)&255;data[p+2]=c&255;data[p+3]=255;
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
