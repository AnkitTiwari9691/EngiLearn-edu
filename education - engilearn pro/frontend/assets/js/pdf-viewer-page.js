import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;

const params = new URLSearchParams(window.location.search);
const file = params.get("file") || "";
const title = params.get("title") || "PYQ Paper";
const embeddedViewer = params.get("embed") === "1";
const titleNode = document.getElementById("pdfViewerTitle");
const frameWrap = document.getElementById("pdfFrameWrap");
const thumbnails = document.getElementById("pdfPageThumbnails");
const toolbar = document.getElementById("pdfReaderToolbar");
const pageCount = document.getElementById("pdfPageCount");
const prevButton = document.getElementById("pdfPrevPage");
const nextButton = document.getElementById("pdfNextPage");
const fitPageButton = document.getElementById("pdfFitPage");
const fitWidthButton = document.getElementById("pdfFitWidth");
const backButton = document.getElementById("pdfBackBtn");

if (embeddedViewer) document.body.classList.add("pdf-viewer-embedded");

titleNode.textContent = title;
document.title = `${title} | EngiLearn`;
backButton.addEventListener("click", () => {
    if (history.length > 1) history.back();
    else window.location.href = "pyq.html";
});

const showState = (heading, message, icon = "fa-spinner fa-spin") => {
    frameWrap.innerHTML = `<div class="pdf-viewer-state"><div><i class="fas ${icon}"></i><h2>${heading}</h2><p>${message}</p></div></div>`;
};

const lookupPyqApiUrl = async (url) => {
    try {
        const response = await fetch("../assets/data/pyq-index.json?v=viewer-fallback", { cache: "force-cache" });
        if (!response.ok) return "";
        const records = await response.json();
        const wantedPath = url.pathname.toLowerCase();
        const wantedSource = `${url.origin}${url.pathname}`.toLowerCase();
        const match = Array.isArray(records) ? records.find((item) => {
            return [item.url, item.fileUrl, item.filePath, item.downloadUrl, item.sourceUrl, item.remoteUrl]
                .some((value) => {
                    const candidate = String(value || "").trim();
                    if (!candidate) return false;
                    try {
                        const parsed = new URL(candidate, window.location.origin);
                        const candidatePath = parsed.pathname.toLowerCase();
                        return `${parsed.origin}${parsed.pathname}`.toLowerCase() === wantedSource
                            || (parsed.origin === window.location.origin && (candidatePath === wantedPath || wantedPath.endsWith(candidatePath)));
                    } catch (error) {
                        return false;
                    }
                });
        }) : null;
        if (!match) return "";
        for (const candidate of [match.filePath, match.fileUrl, match.url]) {
            const value = String(candidate || "").trim();
            if (!value) continue;
            try {
                const normalized = /^(?:pyq-files|uploads)\//i.test(value) ? `/${value}` : value;
                const assetUrl = new URL(normalized, window.location.origin);
                if (assetUrl.origin === window.location.origin && /^\/(?:pyq-files|uploads)\//i.test(assetUrl.pathname)) {
                    return assetUrl.href;
                }
            } catch (error) {
                continue;
            }
        }
        return match.id ? `${window.location.origin}/api/pyq/${encodeURIComponent(match.id)}/download` : "";
    } catch (error) {
        return "";
    }
};

const resolveAllowedFile = async () => {
    if (!file) return "";
    try {
        const url = new URL(file, window.location.href);
        const path = url.pathname;
        if (/^\/pyq-files\//i.test(path) || url.origin !== window.location.origin) {
            const pyqApiUrl = await lookupPyqApiUrl(url);
            if (pyqApiUrl) return pyqApiUrl;
        }
        const localHost = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
        const sameOrigin = url.origin === window.location.origin;
        const allowedPath = /^\/(?:pyq-files|uploads)\//i.test(path) || /^\/api\/pyq\/[^/]+\/download/i.test(path);
        return (sameOrigin || localHost) && allowedPath ? url.href : "";
    } catch (error) {
        return "";
    }
};

let pdfDocument = null;
let currentPage = 1;
let zoomScale = 1.2;
let fitMode = "page";
let activeRenderTask = null;
let resizeTimer = 0;

const updateThumbnailSelection = () => {
    thumbnails.querySelectorAll(".pdf-page-thumb").forEach((button) => {
        const selected = Number(button.dataset.page) === currentPage;
        if (selected) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
    });
};

const updatePageControls = () => {
    pageCount.textContent = `${currentPage} of ${pdfDocument.numPages}`;
    prevButton.disabled = currentPage <= 1;
    nextButton.disabled = currentPage >= pdfDocument.numPages;
    updateThumbnailSelection();
};

const buildPageThumbnails = () => {
    thumbnails.replaceChildren();
    const observer = new IntersectionObserver((entries) => {
        entries.forEach(async (entry) => {
            if (!entry.isIntersecting) return;
            const button = entry.target;
            observer.unobserve(button);
            try {
                const page = await pdfDocument.getPage(Number(button.dataset.page));
                const baseViewport = page.getViewport({ scale: 1 });
                const scale = Math.min(0.2, 94 / baseViewport.width, 122 / baseViewport.height);
                const viewport = page.getViewport({ scale });
                const canvas = document.createElement("canvas");
                canvas.width = Math.ceil(viewport.width);
                canvas.height = Math.ceil(viewport.height);
                canvas.setAttribute("aria-hidden", "true");
                await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
                button.prepend(canvas);
            } catch (error) {
                button.classList.add("thumbnail-unavailable");
            }
        });
    }, { root: thumbnails, rootMargin: "100px 0px" });

    for (let number = 1; number <= pdfDocument.numPages; number += 1) {
        const button = document.createElement("button");
        button.className = "pdf-page-thumb";
        button.type = "button";
        button.dataset.page = String(number);
        button.setAttribute("aria-label", `Show page ${number}`);
        button.innerHTML = `<span>Page ${number}</span>`;
        button.addEventListener("click", () => {
            currentPage = number;
            updateThumbnailSelection();
            renderPage();
        });
        thumbnails.append(button);
        observer.observe(button);
    }
    updateThumbnailSelection();
};

const renderPage = async () => {
    if (!pdfDocument) return;
    activeRenderTask?.cancel();

    try {
        const page = await pdfDocument.getPage(currentPage);
        const baseViewport = page.getViewport({ scale: 1 });
        const availableWidth = Math.max(280, frameWrap.clientWidth - 40);
        const availableHeight = Math.max(220, frameWrap.clientHeight - 40);
        const scale = fitMode === "page"
            ? Math.min(2, availableWidth / baseViewport.width, availableHeight / baseViewport.height)
            : fitMode === "width"
                ? Math.min(2, availableWidth / baseViewport.width)
                : zoomScale;
        const viewport = page.getViewport({ scale });
        const outputScale = Math.min(window.devicePixelRatio || 1, 2);
        const canvas = document.createElement("canvas");
        canvas.className = "pdf-page-canvas";
        canvas.setAttribute("aria-label", `Page ${currentPage} of ${pdfDocument.numPages}`);
        canvas.width = Math.floor(viewport.width * outputScale);
        canvas.height = Math.floor(viewport.height * outputScale);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        frameWrap.replaceChildren(canvas);

        const context = canvas.getContext("2d", { alpha: false });
        activeRenderTask = page.render({
            canvasContext: context,
            viewport,
            transform: outputScale === 1 ? null : [outputScale, 0, 0, outputScale, 0, 0]
        });
        await activeRenderTask.promise;
        frameWrap.scrollTop = 0;
        updatePageControls();
    } catch (error) {
        if (error?.name !== "RenderingCancelledException") {
            showState("Page could not be displayed", "Please return to the PYQ library and try this paper again.", "fa-triangle-exclamation");
        }
    }
};

prevButton.addEventListener("click", () => {
    if (currentPage > 1) {
        currentPage -= 1;
        renderPage();
    }
});
nextButton.addEventListener("click", () => {
    if (currentPage < pdfDocument?.numPages) {
        currentPage += 1;
        renderPage();
    }
});
document.getElementById("pdfZoomIn").addEventListener("click", () => {
    fitMode = "custom";
    zoomScale = Math.min(3, zoomScale + 0.2);
    renderPage();
});
document.getElementById("pdfZoomOut").addEventListener("click", () => {
    fitMode = "custom";
    zoomScale = Math.max(0.5, zoomScale - 0.2);
    renderPage();
});
fitPageButton.addEventListener("click", () => {
    fitMode = "page";
    renderPage();
});
fitWidthButton.addEventListener("click", () => {
    fitMode = "width";
    renderPage();
});
window.addEventListener("resize", () => {
    if (fitMode === "custom") return;
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(renderPage, 120);
});

const pdfUrl = await resolveAllowedFile();
if (!pdfUrl) {
    showState("Paper cannot be opened here", "This paper is unavailable in the EngiLearn viewer. Return to the PYQ library to choose another paper.", "fa-triangle-exclamation");
} else {
    showState("Opening paper...", "EngiLearn is preparing the page.");
    try {
        const loadingTask = pdfjsLib.getDocument({
            url: pdfUrl,
            cMapUrl: new URL("../vendor/pdfjs/cmaps/", import.meta.url).href,
            cMapPacked: true,
            standardFontDataUrl: new URL("../vendor/pdfjs/standard_fonts/", import.meta.url).href,
            wasmUrl: new URL("../vendor/pdfjs/wasm/", import.meta.url).href,
            isEvalSupported: false,
            enableXfa: false
        });
        pdfDocument = await loadingTask.promise;
        currentPage = 1;
        buildPageThumbnails();
        toolbar.hidden = false;
        await renderPage();
    } catch (error) {
        showState("Paper could not be loaded", "Return to the PYQ library and try again. The document may be unavailable.", "fa-triangle-exclamation");
        console.error("EngiLearn PDF render failed:", error);
    }
}
